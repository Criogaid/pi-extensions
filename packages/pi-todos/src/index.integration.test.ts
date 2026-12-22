import "./setup.testing.ts";
import assert from "node:assert/strict";
import type { ContextEvent, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, it, mock } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname } from "node:path";
import {
  createMockCtx,
  createMockPi,
  makeAssistantMessage,
  makeSnapshotEntry,
  makeState,
  makeTask,
  makeToolResult,
  makeUserMessage,
} from "./fixtures.testing.ts";
import { configPath } from "./pi/config.ts";
import { buildTaskContext, TASK_CONTEXT_TYPE } from "./pi/context.ts";
import registerExtension from "./index.ts";
import { PREWARM_DELAY_MS } from "./pi/hooks/task-panel.ts";
import type { TaskState } from "./pi/model.ts";
import * as overlayModule from "./pi/render/overlay.ts";
import { isRecord } from "./pi/schema.ts";
import { getForeground, getForegroundState, getTaskState, setTaskState } from "./pi/store.ts";

const pending = () =>
  makeState([makeTask("1", { status: "in_progress", progress: "Next: run tests" })]);
const branch = (state: TaskState) => [makeSnapshotEntry(state)];
function setup(importer = mock.fn(async () => overlayModule)) {
  const { pi, captured } = createMockPi();
  registerExtension(pi, importer);
  async function emit(name: string, event: unknown, ctx: ExtensionToolContext) {
    const results = [];
    for (const handler of captured.events.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  }
  async function context(
    ctx: ExtensionToolContext,
    original: ContextEvent["messages"] = [makeUserMessage("Continue")],
  ) {
    const [result] = await emit("context", { messages: original }, ctx);
    if (result === undefined) return [];
    if (!isRecord(result) || !Array.isArray(result.messages))
      throw new Error("invalid context result");
    assert.deepEqual(
      result.messages.filter(
        (message) => !isRecord(message) || message.customType !== TASK_CONTEXT_TYPE,
      ),
      original,
    );
    return result.messages.filter(
      (message) => isRecord(message) && message.customType === TASK_CONTEXT_TYPE,
    );
  }
  async function write(ctx: ExtensionToolContext, input: unknown) {
    const tool = captured.tools.get("TaskWrite");
    if (!tool?.prepareArguments) throw new Error("missing tool");
    const result = await tool.execute(
      "write",
      tool.prepareArguments(input),
      undefined,
      undefined,
      ctx,
    );
    await emit(
      "tool_execution_end",
      { toolName: "TaskWrite", result, isError: result.isError },
      ctx,
    );
    return result;
  }
  return { pi, captured, importer, emit, context, write };
}
beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
});
describe("session lifecycle", () => {
  it("isolates foreground, child, and headless task states", async () => {
    const h = setup();
    const parent = createMockCtx({ sessionId: "parent", hasUI: true, branch: branch(pending()) });
    const child = createMockCtx({ sessionId: "child", branch: branch(makeState([makeTask("5")])) });
    await h.emit("session_start", {}, child);
    assert.equal(getForeground(), undefined);
    await h.emit("session_start", {}, parent);
    await h.write(child, {
      operations: [{ action: "update", id: "5", set: { progress: "Child only" } }],
    });
    assert.deepEqual(getForegroundState(), pending());
    assert.ok(!JSON.stringify(await h.context(parent)).includes("Child only"));
    assert.equal(child.ui.setWidget.mock.callCount(), 0);
    const selectedChildBranch = makeState([makeTask("6", { status: "completed" })]);
    child.sessionManager.getBranch.mock.mockImplementation(() => branch(selectedChildBranch));
    await h.emit("session_tree", {}, child);
    assert.deepEqual(getTaskState("child"), selectedChildBranch);
    assert.deepEqual(getForegroundState(), pending());
    await h.emit("session_shutdown", {}, child);
    assert.equal(getForeground(), "parent");
    await h.emit("session_shutdown", {}, parent);
    assert.equal(getForeground(), undefined);
  });
  it("restores on compaction and tree navigation and blocks old snapshots", async () => {
    const h = setup();
    const ctx = createMockCtx({ branch: branch(pending()) });
    await h.emit("session_start", {}, ctx);
    const next = makeState([makeTask("5")], 9);
    ctx.sessionManager.getBranch.mock.mockImplementation(() => branch(next));
    await h.emit("session_compact", {}, ctx);
    assert.deepEqual(getTaskState("test-session"), next);
    const old = { ...makeSnapshotEntry(next), data: { version: 1 } };
    ctx.sessionManager.getBranch.mock.mockImplementation(() => [old]);
    await assert.rejects(h.emit("session_tree", {}, ctx));
    const result = await h.write(ctx, { operations: [{ action: "delete", id: "5" }] });
    assert.equal(result.isError, true);
    assert.equal(h.pi.appendEntry.mock.callCount(), 0);
    ctx.sessionManager.getBranch.mock.mockImplementation(() => branch(next));
    await h.emit("session_tree", {}, ctx);
    assert.deepEqual(getTaskState("test-session"), next);
  });
  it("retains completed work on run start and reopens it", async () => {
    const h = setup();
    const done = makeState([makeTask("1", { status: "completed" })]);
    const ctx = createMockCtx({ hasUI: true, branch: branch(done) });
    await h.emit("session_start", {}, ctx);
    await h.emit("agent_start", {}, ctx);
    assert.deepEqual(getTaskState("test-session"), done);
    assert.equal(ctx.ui.setWidget.mock.callCount(), 0);
    await h.write(ctx, {
      operations: [{ action: "update", id: "1", set: { status: "in_progress" } }],
    });
    assert.ok(ctx.ui.setWidget.mock.callCount() > 0);
  });
});
describe("carried-over task context", () => {
  const summary = {
    role: "compactionSummary" as const,
    summary: "Earlier work",
    tokensBefore: 1000,
    timestamp: 0,
  };
  function view(state: TaskState, timestamp = Date.parse("2026-01-01T00:00:00.000Z")) {
    return {
      role: "custom",
      customType: TASK_CONTEXT_TYPE,
      display: false,
      content: buildTaskContext(state),
      timestamp,
    };
  }
  it("returns undefined while the snapshot's TaskWrite result is visible", async () => {
    const h = setup();
    const ctx = createMockCtx({ branch: [makeSnapshotEntry(pending(), "write")] });
    await h.emit("session_start", {}, ctx);
    const messages = [
      makeUserMessage("Continue"),
      makeToolResult({ toolName: "TaskWrite", toolCallId: "write" }),
    ];
    assert.deepEqual(await h.emit("context", { messages }, ctx), [undefined]);
  });
  for (const isError of [false, true]) {
    it(`does not inject nested writes while their outer results are visible, including failures: ${isError}`, async () => {
      const h = setup();
      const first = makeSnapshotEntry(pending(), "wrapper/1");
      const ctx = createMockCtx({ branch: [first] });
      await h.emit("session_start", {}, ctx);
      const messages = [makeToolResult({ toolName: "codemode", toolCallId: "wrapper", isError })];
      assert.deepEqual(await h.emit("context", { messages }, ctx), [undefined]);
      ctx.sessionManager.getBranch.mock.mockImplementation(() => [
        first,
        makeSnapshotEntry(makeState([makeTask("1", { progress: "Updated" })]), "next-wrapper/1/2"),
      ]);
      messages.push(makeToolResult({ toolName: "wrapper", toolCallId: "next-wrapper", isError }));
      assert.deepEqual(await h.emit("context", { messages }, ctx), [undefined]);
    });
  }
  it("keeps the compacted baseline fixed through nested writes and restores them after another compaction", async () => {
    const h = setup();
    const hidden = makeSnapshotEntry(pending(), "old-wrapper/1");
    const ctx = createMockCtx({ branch: [hidden] });
    await h.emit("session_start", {}, ctx);
    const messages: ContextEvent["messages"] = [summary, makeUserMessage("Continue")];
    assert.deepEqual(await h.emit("context", { messages }, ctx), [
      { messages: [summary, view(pending()), messages[1]] },
    ]);
    const updated = makeState([
      makeTask("1", { status: "in_progress", progress: "Nested checkpoint" }),
    ]);
    ctx.sessionManager.getBranch.mock.mockImplementation(() => [
      hidden,
      makeSnapshotEntry(updated, "wrapper/1"),
    ]);
    messages.push(
      makeToolResult({
        toolName: "codemode",
        toolCallId: "wrapper",
        nestedCalls: { calls: [], complete: false },
      }),
    );
    assert.deepEqual(await h.emit("context", { messages }, ctx), [
      { messages: [summary, view(pending()), ...messages.slice(1)] },
    ]);
    await h.emit("session_compact", {}, ctx);
    assert.deepEqual(await h.context(ctx, [summary, makeUserMessage("Continue again")]), [
      view(updated),
    ]);
  });
  it("inserts the hidden snapshot immediately after the compaction summary and survives a non-task round trip", async () => {
    const h = setup();
    const snapshot = makeSnapshotEntry(pending(), "hidden-write");
    const ctx = createMockCtx({ branch: [snapshot] });
    await h.emit("session_start", {}, ctx);
    await h.emit("session_compact", {}, ctx);
    const messages: ContextEvent["messages"] = [summary, makeUserMessage("Continue")];
    assert.deepEqual(await h.emit("context", { messages }, ctx), [
      { messages: [summary, view(pending()), messages[1]] },
    ]);
    await h.emit("message_end", { message: makeAssistantMessage(["read"]) }, ctx);
    await h.emit("tool_execution_end", { toolName: "read", isError: false }, ctx);
    const next = [
      ...messages,
      makeAssistantMessage(["read"]),
      makeToolResult({ toolName: "read" }),
    ];
    assert.deepEqual(await h.emit("context", { messages: next }, ctx), [
      { messages: [summary, view(pending()), ...next.slice(1)] },
    ]);
    assert.equal(h.pi.appendEntry.mock.callCount(), 0);
  });
  it("keeps the injected prefix identical as visible assistant and TaskWrite results are appended", async () => {
    const h = setup();
    const nextState = makeState([
      makeTask("1", { status: "in_progress", progress: "Tests passed" }),
    ]);
    const ctx = createMockCtx({
      branch: [makeSnapshotEntry(pending(), "hidden"), makeSnapshotEntry(nextState, "visible")],
    });
    await h.emit("session_start", {}, ctx);
    const messages: ContextEvent["messages"] = [
      summary,
      makeUserMessage("Continue"),
      makeToolResult({ toolName: "TaskWrite", toolCallId: "visible" }),
    ];
    const [first] = await h.emit("context", { messages }, ctx);
    assert.deepEqual(first, { messages: [summary, view(pending()), ...messages.slice(1)] });
    messages.push(makeAssistantMessage(["TaskWrite"]));
    const [second] = await h.emit("context", { messages }, ctx);
    assert.deepEqual(second, { messages: [summary, view(pending()), ...messages.slice(1)] });
    messages.push(makeToolResult({ toolName: "TaskWrite", toolCallId: "new-visible" }));
    const [third] = await h.emit("context", { messages }, ctx);
    assert.deepEqual(third, { messages: [summary, view(pending()), ...messages.slice(1)] });
  });
  it("uses only the hidden state before the first visible snapshot even after later writes", async () => {
    const h = setup();
    const hidden = makeSnapshotEntry(pending(), "hidden");
    const ctx = createMockCtx({ branch: [hidden] });
    await h.emit("session_start", {}, ctx);
    await h.write(ctx, {
      operations: [{ action: "update", id: "1", set: { progress: "Tests passed" } }],
    });
    const updated = getTaskState("test-session");
    ctx.sessionManager.getBranch.mock.mockImplementation(() => [
      hidden,
      makeSnapshotEntry(updated, "write"),
    ]);
    const messages = [makeToolResult({ toolName: "TaskWrite", toolCallId: "write" })];
    assert.deepEqual(await h.context(ctx, messages), [view(pending())]);
    await h.write(ctx, {
      operations: [{ action: "update", id: "1", set: { status: "completed" } }],
    });
    ctx.sessionManager.getBranch.mock.mockImplementation(() => [
      hidden,
      makeSnapshotEntry(updated, "write"),
      makeSnapshotEntry(getTaskState("test-session"), "finished"),
    ]);
    assert.deepEqual(await h.context(ctx, messages), [view(pending())]);
  });
  it("carries over unfinished work without skipped tasks or their reasons", async () => {
    const h = setup();
    const unfinished = pending();
    const state = makeState([
      ...unfinished.tasks,
      makeTask("2", { status: "skipped", skipReason: "Covered elsewhere" }),
    ]);
    const ctx = createMockCtx({ branch: [makeSnapshotEntry(state, "hidden")] });
    await h.emit("session_start", {}, ctx);
    const user = makeUserMessage("Continue");
    assert.deepEqual(await h.emit("context", { messages: [summary, user] }, ctx), [
      { messages: [summary, view(unfinished), user] },
    ]);
  });
  for (const state of [
    makeState(),
    makeState([makeTask("1", { status: "completed" })]),
    makeState([makeTask("1", { status: "skipped", skipReason: "Covered elsewhere" })]),
  ]) {
    it(`returns undefined when the hidden snapshot has no unfinished tasks: ${JSON.stringify(state)}`, async () => {
      const h = setup();
      const ctx = createMockCtx({ branch: [makeSnapshotEntry(state, "hidden")] });
      await h.emit("session_start", {}, ctx);
      assert.deepEqual(
        await h.emit("context", { messages: [summary, makeUserMessage("Continue")] }, ctx),
        [undefined],
      );
    });
  }
  it("returns undefined when there are no snapshots", async () => {
    const h = setup();
    const ctx = createMockCtx();
    await h.emit("session_start", {}, ctx);
    assert.deepEqual(await h.emit("context", { messages: [makeUserMessage("Continue")] }, ctx), [
      undefined,
    ]);
  });
  for (const unfinished of [true, false]) {
    it(`filters a returned old view when hidden unfinished work exists: ${unfinished}`, async () => {
      const h = setup();
      const state = unfinished ? pending() : makeState();
      const ctx = createMockCtx({ branch: branch(state) });
      await h.emit("session_start", {}, ctx);
      const user = makeUserMessage("Continue");
      const messages = [
        summary,
        user,
        { ...view(pending()), role: "custom" as const, content: "old view" },
      ];
      assert.deepEqual(await h.emit("context", { messages }, ctx), [
        { messages: unfinished ? [summary, view(state), user] : [summary, user] },
      ]);
    });
  }
  it("inserts at zero without a compaction summary and uses the hidden snapshot timestamp", async () => {
    const h = setup();
    const timestamp = "2026-02-03T04:05:06.000Z";
    const ctx = createMockCtx({ branch: [{ ...makeSnapshotEntry(pending()), timestamp }] });
    await h.emit("session_start", {}, ctx);
    const user = makeUserMessage("Continue");
    assert.deepEqual(await h.emit("context", { messages: [user] }, ctx), [
      { messages: [view(pending(), Date.parse(timestamp)), user] },
    ]);
  });
  it("propagates a failed session restoration from the context hook", async () => {
    const h = setup();
    const ctx = createMockCtx({
      branch: [{ ...makeSnapshotEntry(pending()), data: { version: 1 } }],
    });
    await assert.rejects(h.emit("session_start", {}, ctx));
    await assert.rejects(h.emit("context", { messages: [makeUserMessage("Continue")] }, ctx));
  });
  it("returns undefined when task context is disabled", async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ taskContext: false }));
    const h = setup();
    const ctx = createMockCtx({ branch: branch(pending()) });
    await h.emit("session_start", {}, ctx);
    assert.deepEqual(await h.emit("context", { messages: [makeUserMessage("Continue")] }, ctx), [
      undefined,
    ]);
  });
});
describe("TaskWrite skip notices", () => {
  it("warns once for two skips and sanitizes subjects and reasons", async () => {
    const h = setup();
    const ctx = createMockCtx({
      hasUI: true,
      branch: branch(makeState([makeTask("1"), makeTask("2")])),
    });
    await h.emit("session_start", {}, ctx);
    const result = await h.write(ctx, {
      operations: [
        {
          action: "update",
          id: "1",
          set: {
            subject: "Run\u001b[31m tests\nnow",
            status: "skipped",
            skipReason: "Suite\u0007 is slow",
          },
        },
        {
          action: "update",
          id: "2",
          set: { status: "skipped", skipReason: "Covered elsewhere" },
        },
      ],
    });
    assert.equal(result.isError, false);
    assert.deepEqual(
      ctx.ui.notify.mock.calls.map((call) => call.arguments),
      [
        [
          "#1 Run tests now › skipped: Suite is slow\n#2 Task 2 › skipped: Covered elsewhere",
          "warning",
        ],
      ],
    );
  });

  const skip = {
    action: "update",
    id: "1",
    set: { status: "skipped", skipReason: "Covered elsewhere" },
  };

  it("does not notify when a headless write skips a task", async () => {
    const h = setup();
    const ctx = createMockCtx({ branch: branch(pending()) });
    await h.emit("session_start", {}, ctx);
    const result = await h.write(ctx, { operations: [skip] });
    assert.equal(result.isError, false);
    assert.equal(ctx.ui.notify.mock.callCount(), 0);
  });

  it("does not notify when saving the skip fails", async () => {
    const h = setup();
    const ctx = createMockCtx({ hasUI: true, branch: branch(pending()) });
    await h.emit("session_start", {}, ctx);
    h.pi.appendEntry.mock.mockImplementation(() => {
      throw new Error("Disk full");
    });
    const result = await h.write(ctx, { operations: [skip] });
    assert.equal(result.isError, true);
    assert.equal(ctx.ui.notify.mock.callCount(), 0);
  });

  it("does not notify when only the reason of a skipped task changes", async () => {
    const h = setup();
    const ctx = createMockCtx({
      hasUI: true,
      branch: branch(
        makeState([makeTask("1", { status: "skipped", skipReason: "Original reason" })]),
      ),
    });
    await h.emit("session_start", {}, ctx);
    const result = await h.write(ctx, {
      operations: [{ action: "update", id: "1", set: { skipReason: "Covered elsewhere" } }],
    });
    assert.equal(result.isError, false);
    assert.equal(ctx.ui.notify.mock.callCount(), 0);
  });

  it("does not notify when a task is skipped and reopened in the same write", async () => {
    const h = setup();
    const ctx = createMockCtx({ hasUI: true, branch: branch(pending()) });
    await h.emit("session_start", {}, ctx);
    const result = await h.write(ctx, {
      // Save a changed final state so this exercises notice selection after persistence.
      operations: [skip, { action: "update", id: "1", set: { status: "pending" } }],
    });
    assert.equal(result.isError, false);
    assert.equal(ctx.ui.notify.mock.callCount(), 0);
  });
});

describe("overlay lifecycle", () => {
  it("does not start resources at factory time or for headless sessions", async () => {
    const h = setup();
    mock.timers.tick(PREWARM_DELAY_MS);
    await h.emit("session_start", {}, createMockCtx());
    mock.timers.tick(PREWARM_DELAY_MS);
    assert.equal(h.importer.mock.callCount(), 0);
    const ctx = createMockCtx({ hasUI: true });
    await h.emit("session_start", {}, ctx);
    mock.timers.tick(PREWARM_DELAY_MS);
    assert.equal(h.importer.mock.callCount(), 1);
    assert.equal(ctx.ui.setWidget.mock.callCount(), 0);
  });
  it("warns about the last skipped task and removes the visible panel", async () => {
    const h = setup();
    const ctx = createMockCtx({ hasUI: true, branch: branch(pending()) });
    await h.emit("session_start", {}, ctx);
    const [widgetKey, widget] = ctx.ui.setWidget.mock.calls.at(-1)?.arguments ?? [];
    assert.equal(widgetKey, "pi-todos");
    assert.equal(typeof widget, "function");
    ctx.ui.setWidget.mock.resetCalls();

    const result = await h.write(ctx, {
      operations: [
        { action: "update", id: "1", set: { status: "skipped", skipReason: "Suite is slow" } },
      ],
    });
    assert.equal(result.isError, false);
    assert.partialDeepStrictEqual(result.structuredContent, { active: { tasks: [], total: 0 } });
    assert.ok(isRecord(result.structuredContent) && !("nextReady" in result.structuredContent));
    assert.deepEqual(
      ctx.ui.notify.mock.calls.map((call) => call.arguments),
      [["#1 Task 1 › skipped: Suite is slow", "warning"]],
    );
    assert.deepEqual(
      ctx.ui.setWidget.mock.calls.map((call) => call.arguments),
      [["pi-todos", undefined]],
    );
  });
  it("refreshes successful writes only", async (t) => {
    const h = setup();
    const ctx = createMockCtx({ hasUI: true, branch: branch(pending()) });
    const updates = t.mock.method(overlayModule.TodoOverlay.prototype, "update");
    await h.emit("session_start", {}, ctx);
    const initial = updates.mock.calls.length;
    await h.emit("tool_execution_end", { toolName: "TaskRead", isError: false }, ctx);
    await h.emit("tool_execution_end", { toolName: "TaskWrite", isError: true }, ctx);
    assert.equal(updates.mock.callCount(), initial);
    await h.emit("tool_execution_end", { toolName: "TaskWrite", isError: false }, ctx);
    assert.equal(updates.mock.callCount(), initial + 1);
  });
  it("ignores a delayed import after its session shuts down", async () => {
    let resolve: (module: typeof overlayModule) => void = () => {
      throw new Error("not started");
    };
    const h = setup(
      mock.fn(
        () =>
          new Promise<typeof overlayModule>((accept) => {
            resolve = accept;
          }),
      ),
    );
    const old = createMockCtx({ sessionId: "old", hasUI: true });
    await h.emit("session_start", {}, old);
    setTaskState("old", pending());
    const refresh = h.emit("tool_execution_end", { toolName: "TaskWrite", isError: false }, old);
    await h.emit("session_shutdown", {}, old);
    const next = createMockCtx({ sessionId: "next", hasUI: true, branch: branch(pending()) });
    const start = h.emit("session_start", {}, next);
    resolve(overlayModule);
    await Promise.all([refresh, start]);
    assert.equal(old.ui.setWidget.mock.callCount(), 0);
    assert.equal(getForeground(), "next");
  });
});

it("does not remove the foreground panel when a child restoration fails", async () => {
  const h = setup();
  const parent = createMockCtx({ sessionId: "parent", hasUI: true, branch: branch(pending()) });
  await h.emit("session_start", {}, parent);
  const child = createMockCtx({
    sessionId: "child",
    branch: [{ ...makeSnapshotEntry(pending()), data: { version: 1 } }],
  });
  await assert.rejects(h.emit("session_start", {}, child));
  for (const call of parent.ui.setWidget.mock.calls)
    assert.notDeepEqual(call.arguments, ["pi-todos", undefined]);
  assert.deepEqual(getForegroundState(), pending());
});
it("recovers the foreground panel after a failed startup once a valid branch is selected and isolates child events", async (t) => {
  const h = setup();
  const childRunner = setup();
  const old = { ...makeSnapshotEntry(pending()), data: { version: 1 } };
  const parent = createMockCtx({ sessionId: "parent", hasUI: true, branch: [old] });
  const child = createMockCtx({ sessionId: "child", branch: branch(makeState([makeTask("5")])) });
  await assert.rejects(h.emit("session_start", {}, parent));
  assert.equal(getForeground(), "parent");
  await childRunner.emit("session_start", {}, child);
  const warn = t.mock.method(console, "warn", () => {});
  await childRunner.write(child, {
    operations: [{ action: "update", id: "5", set: { progress: "Child write" } }],
  });
  assert.equal(warn.mock.callCount(), 0);
  const stale = new Proxy({} as ExtensionToolContext, {
    get() {
      throw new Error("Extension context is stale after session replacement");
    },
  });
  await childRunner.emit("session_shutdown", {}, stale);
  assert.equal(getForeground(), "parent");
  parent.sessionManager.getBranch.mock.mockImplementation(() => branch(pending()));
  await h.emit("session_tree", {}, parent);
  assert.ok(
    parent.ui.setWidget.mock.calls.some(
      ({ arguments: args }) =>
        args.length === 3 &&
        args[0] === "pi-todos" &&
        typeof args[1] === "function" &&
        isDeepStrictEqual(args[2], { placement: "aboveEditor" }),
    ),
  );
  assert.deepEqual(getForegroundState(), pending());
});
