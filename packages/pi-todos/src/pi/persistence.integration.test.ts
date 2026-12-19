import "../setup.testing.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { JsonObject, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

// The same contract probes can exercise an installed host without changing dependencies.
const hostRoot =
  process.env.PI_TODOS_TEST_HOST_ROOT ??
  fileURLToPath(
    new URL("../../../../node_modules/@earendil-works/pi-coding-agent", import.meta.url),
  );
const corePackage = findPackageJSON(
  "@earendil-works/pi-agent-core",
  pathToFileURL(join(resolve(hostRoot), "package.json")),
);
if (!corePackage) throw new Error("Selected host has no pi-agent-core package");
const hostUrl = (path: string) => pathToFileURL(join(hostRoot, path)).href;
// These typed boundaries deliberately require the selected host to implement the checked API.
const {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
}: typeof import("@earendil-works/pi-coding-agent") = await import(hostUrl("dist/index.js"));
const {
  createCodemodeExtension,
}: typeof import("../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js") =
  await import(hostUrl("dist/extensions/codemode/index.js"));
const aiPackage = findPackageJSON(
  "@earendil-works/pi-ai",
  pathToFileURL(join(resolve(hostRoot), "package.json")),
);
if (!aiPackage) throw new Error("Selected host has no pi-ai package");
const {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
}: typeof import("../../../../node_modules/@earendil-works/pi-ai/dist/providers/faux.js") =
  await import(pathToFileURL(join(dirname(aiPackage), "dist/providers/faux.js")).href);
const {
  NESTED_CALL_LIMITS,
  NestedToolCallRunner,
}: typeof import("../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/nested-tool-calls.js") =
  await import(hostUrl("dist/core/nested-tool-calls.js"));
const {
  wrapToolDefinition,
}: typeof import("../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js") =
  await import(hostUrl("dist/core/tools/tool-definition-wrapper.js"));
const {
  runToolCall,
}: typeof import("../../../../node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js") =
  await import(pathToFileURL(join(dirname(corePackage), "dist/agent-loop.js")).href);

import {
  createMockCtx,
  createMockPi,
  makeAssistantMessage,
  makeState,
  makeTask,
  makeToolResult,
  makeUserMessage,
} from "../fixtures.testing.ts";
import { buildTaskContext } from "./context.ts";
import registerExtension from "../index.ts";
import { isRecord } from "./schema.ts";
import { replayFromBranch, snapshotOf, TASKS_SNAPSHOT_TYPE } from "./persistence.ts";
import { getTaskState } from "./store.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "pi-task-replay-"));
  directories.push(directory);
  let manager = SessionManager.create(process.cwd(), directory);
  manager.appendMessage(makeUserMessage("Track work"));
  const ctx = () => ({ ...createMockCtx(), sessionManager: manager });
  function register() {
    const registration = createMockPi({
      appendEntry: (type, data) => {
        manager.appendCustomEntry(type, data);
      },
    });
    registerExtension(registration.pi);
    return registration;
  }
  let registration = register();
  async function emit(name: string, event: unknown) {
    for (const handler of registration.captured.events.get(name) ?? []) await handler(event, ctx());
  }
  await emit("session_start", {});
  const tools = () =>
    Array.from(registration.captured.tools.values(), (definition) =>
      wrapToolDefinition(definition, ctx),
    );
  function run(
    call: Parameters<typeof runToolCall>[0],
    signal?: AbortSignal,
    onUpdate?: Parameters<typeof runToolCall>[1]["onUpdate"],
  ) {
    const available = tools();
    return runToolCall(call, {
      tools: available,
      assistantMessage: makeAssistantMessage(),
      context: { messages: [], tools: available },
      signal,
      onUpdate,
    });
  }
  let nextCall = 0;
  async function call(name: string, args: JsonObject = {}) {
    const id = `direct-${++nextCall}`;
    manager.appendMessage(makeAssistantMessage([name]));
    const outcome = await run({ type: "toolCall", id, name, arguments: args });
    await emit("tool_execution_end", {
      toolName: name,
      toolCallId: id,
      result: outcome.result,
      isError: outcome.isError,
    });
    manager.appendMessage(
      makeToolResult({
        toolName: name,
        toolCallId: id,
        isError: outcome.isError,
        details: outcome.result.details,
      }),
    );
    return outcome;
  }
  async function nested(
    calls: readonly { name: string; args: unknown }[],
    concurrent = false,
    wrapperError = false,
  ) {
    const id = `wrapper-${++nextCall}`;
    manager.appendMessage(makeAssistantMessage(["codemode"]));
    const runner = new NestedToolCallRunner({
      getTools: tools,
      isSequential: () => false,
      emit: async (event) => {
        await emit(event.type, event);
      },
      runToolCall: (toolCall, _parent, signal, onUpdate) => run(toolCall, signal, onUpdate),
    });
    const outcomes = [];
    if (concurrent)
      outcomes.push(
        ...(await Promise.all(calls.map(({ name, args }) => runner.execute(id, name, args)))),
      );
    else for (const { name, args } of calls) outcomes.push(await runner.execute(id, name, args));
    const nestedCalls = runner.takeRecord(id)?.calls;
    manager.appendMessage(
      makeToolResult({ toolName: "codemode", toolCallId: id, isError: wrapperError, nestedCalls }),
    );
    return { outcomes, nestedCalls };
  }
  async function reload() {
    const file = manager.getSessionFile();
    if (!file) throw new Error("session not persisted");
    await emit("session_shutdown", {});
    manager = SessionManager.open(file, directory);
    registration = register();
    await emit("session_start", {});
    return state();
  }
  const state = () => getTaskState(manager.getSessionId());
  return {
    call,
    nested,
    reload,
    state,
    emit,
    manager: () => manager,
    snapshotCount: () =>
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === TASKS_SNAPSHOT_TYPE)
        .length,
  };
}
function createdId(outcome: Awaited<ReturnType<typeof runToolCall>>): string {
  assert.equal(outcome.isError, false);
  const output = outcome.result.structuredContent;
  if (
    !isRecord(output) ||
    !Array.isArray(output.outcomes) ||
    !isRecord(output.outcomes[0]) ||
    typeof output.outcomes[0].id !== "string"
  )
    throw new Error("missing structured task id");
  return output.outcomes[0].id;
}
const createArgs = (subject: string, description = "Requirements") => ({
  operations: [{ action: "create", task: { subject, description } }],
});
const updateArgs = (id: string, set: JsonObject) => ({
  operations: [{ action: "update", id, set }],
});

describe("task persistence through the real Pi host", () => {
  it("distinguishes the memory view from a snapshot persisted before append threw", async (t) => {
    const h = await setup();
    const manager = h.manager();
    const append = manager.appendCustomEntry.bind(manager);
    t.mock.method(manager, "appendCustomEntry").mock.mockImplementationOnce((type, data) => {
      append(type, data);
      throw new Error("Failure after append");
    });
    const write = await h.call("TaskWrite", createArgs("Check the disk"));
    assert.equal(write.isError, true);
    assert.partialDeepStrictEqual(write.result.structuredContent, {
      error: "STORAGE_ERROR",
      active: { total: 0 },
    });
    const read = (await h.call("TaskRead")).result.structuredContent;
    assert.ok(isRecord(read));
    assert.deepEqual(read.tasks, []);
    assert.equal(read.total, 0);
    const restored = await h.reload();
    assert.equal(restored.tasks.length, 1);
    assert.partialDeepStrictEqual(restored.tasks, [{ id: "1", subject: "Check the disk" }]);
  });
  it("delivers compact direct results and rejects a whole details page on an unknown ID", async () => {
    const h = await setup();
    const subject = "Run checks\n- 9 done";
    const write = await h.call("TaskWrite", createArgs(subject));
    const read = await h.call("TaskRead");
    const failed = await h.call("TaskRead", { view: "details", ids: ["1", "17"] });
    assert.ok(
      isRecord(read.result.structuredContent) && Array.isArray(read.result.structuredContent.tasks),
    );
    assert.equal(read.result.structuredContent.tasks.length, 1);
    assert.partialDeepStrictEqual(read.result.structuredContent, {
      tasks: [{ subject }],
      total: 1,
    });
    assert.equal(failed.isError, true);
    assert.partialDeepStrictEqual(failed.result.structuredContent, {
      error: "NOT_FOUND",
      field: "ids",
      id: "17",
      active: { total: 1 },
    });
    assert.ok(
      isRecord(failed.result.structuredContent) && !("tasks" in failed.result.structuredContent),
    );
    for (const { result } of [write, read, failed]) {
      assert.deepEqual(result.content, [
        { type: "text", text: JSON.stringify(result.structuredContent) },
      ]);
      assert.deepEqual(result.details, result.structuredContent);
      assert.ok(isRecord(result.details) && !("ok" in result.details));
      if (isRecord(result.details.active)) assert.ok(!("ok" in result.details.active));
    }
  });
  it("runs direct atomic batches and reads through provider argument validation", async () => {
    const h = await setup();
    const id = createdId(await h.call("TaskWrite", createArgs("Build")));
    const result = await h.call("TaskWrite", {
      operations: [
        { action: "update", id, set: { status: "completed", progress: "Verified" } },
        {
          action: "create",
          task: { subject: "Next", description: "Requirements", status: "in_progress" },
        },
      ],
    });
    assert.equal(result.isError, false);
    const read = await h.call("TaskRead", { view: "details", ids: [id] });
    assert.ok(
      isRecord(read.result.structuredContent) && Array.isArray(read.result.structuredContent.tasks),
    );
    assert.equal(read.result.structuredContent.tasks.length, 1);
    assert.partialDeepStrictEqual(read.result.structuredContent, {
      tasks: [{ id, status: "completed", progress: "Verified" }],
    });
    assert.equal(h.snapshotCount(), 2);
    const state = structuredClone(h.state());
    assert.deepEqual(await h.reload(), state);
  });
  it("runs nested tools with structured results and restores snapshots when wrapper diagnostics omit arguments", async () => {
    const h = await setup();
    const description = "x".repeat(NESTED_CALL_LIMITS.maxArgumentBytesPerCall / 2);
    const args = {
      operations: [
        {
          action: "create",
          task: {
            subject: "Nested",
            description,
            metadata: { extra: "y".repeat(description.length) },
          },
        },
      ],
    };
    const { outcomes, nestedCalls } = await h.nested([
      { name: "TaskWrite", args },
      { name: "TaskRead", args: {} },
    ]);
    createdId(outcomes[0]);
    assert.equal(nestedCalls?.calls[0]?.arguments, undefined);
    const before = structuredClone(h.state());
    assert.deepEqual(await h.reload(), before);
  });
  it("preserves writes omitted from the bounded nested-call record", async () => {
    const h = await setup();
    const calls = Array.from({ length: NESTED_CALL_LIMITS.maxCalls + 1 }, (_, i) => ({
      name: "TaskWrite",
      args: createArgs(`Task ${i}`),
    }));
    const { outcomes, nestedCalls } = await h.nested(calls);
    assert.equal(
      outcomes.every((outcome) => !outcome.isError),
      true,
    );
    assert.ok(nestedCalls && nestedCalls.calls.length < outcomes.length);
    assert.equal((await h.reload()).tasks.length, calls.length);
  });
  it("serializes concurrent nested writes and retains a write when its wrapper fails", async () => {
    const h = await setup();
    const { outcomes } = await h.nested(
      ["A", "B", "C"].map((subject) => ({ name: "TaskWrite", args: createArgs(subject) })),
      true,
      true,
    );
    assert.equal(new Set(outcomes.map(createdId)).size, 3);
    assert.equal((await h.reload()).tasks.length, 3);
  });
  it("rejects numeric IDs, old names, unknown fields, and failed batches without snapshots", async () => {
    const h = await setup();
    await h.call("TaskWrite", createArgs("Saved"));
    const before = structuredClone(h.state());
    for (const [name, args] of [
      ["TaskCreate", { subject: "Old", description: "Old" }],
      ["TaskWrite", { operations: [{ action: "update", id: 1, set: {} }] }],
      ["TaskWrite", { operations: [{ action: "update", id: "1", set: { addBlockedBy: [] } }] }],
      [
        "TaskWrite",
        { operations: [...createArgs("Rolled back").operations, { action: "delete", id: "99" }] },
      ],
    ] satisfies [string, JsonObject][])
      assert.equal((await h.call(name, args)).isError, true);
    await h.call("TaskRead");
    await h.call("TaskWrite", updateArgs("1", {}));
    assert.equal(h.snapshotCount(), 1);
    assert.deepEqual(await h.reload(), before);
  });
  it("rejects non-JSON nested metadata arrays before saving and retains dense arrays after reopening", async () => {
    const h = await setup();
    await h.call("TaskWrite", createArgs("Saved"));
    const before = structuredClone(h.state());
    for (const values of [
      new Array<string>(2),
      Object.assign(["saved"], { extra: "lost" }),
      Object.assign(new Array<string>(1), { extra: "lost" }),
    ]) {
      const { outcomes } = await h.nested([
        {
          name: "TaskWrite",
          args: {
            operations: [
              ...createArgs("Rejected batch").operations,
              { action: "update", id: "1", set: { metadata: { values } } },
            ],
          },
        },
      ]);
      assert.equal(outcomes[0].isError, true);
      assert.deepEqual(h.state(), before);
      assert.equal(h.snapshotCount(), 1);
    }
    const metadata = { values: [[], [null, null], ["saved", { nested: [] }]] };
    assert.equal((await h.call("TaskWrite", updateArgs("1", { metadata }))).isError, false);
    assert.deepEqual((await h.reload()).tasks[0].metadata, metadata);
  });
  it("cleans deleted dependencies and retains completed work across a new run", async () => {
    const h = await setup();
    await h.call("TaskWrite", createArgs("First"));
    await h.call("TaskWrite", createArgs("Second"));
    await h.call("TaskWrite", updateArgs("2", { dependsOn: ["1"] }));
    await h.call("TaskWrite", {
      operations: [
        { action: "delete", id: "1" },
        { action: "update", id: "2", set: { status: "completed" } },
      ],
    });
    await h.emit("agent_start", {});
    const restored = await h.reload();
    assert.equal(restored.tasks.length, 1);
    assert.deepEqual(restored.tasks[0].dependsOn, []);
    assert.partialDeepStrictEqual(restored.tasks, [{ id: "2", status: "completed" }]);
    assert.equal(createdId(await h.call("TaskWrite", createArgs("Third"))), "3");
  });
  it("restores the selected branch and survives real compaction", async () => {
    const h = await setup();
    await h.call("TaskWrite", createArgs("First"));
    const firstLeaf = h.manager().getLeafId();
    if (!firstLeaf) throw new Error("missing branch point");
    await h.call("TaskWrite", createArgs("Abandoned"));
    h.manager().branch(firstLeaf);
    await h.emit("session_tree", {});
    assert.deepEqual(
      h.state().tasks.map((task) => task.subject),
      ["First"],
    );
    await h.call("TaskWrite", createArgs("New branch"));
    const before = structuredClone(h.state());
    h.manager().appendCompaction("Summary", h.manager().getLeafId(), 100);
    await h.emit("session_compact", {});
    assert.deepEqual(await h.reload(), before);
  });
  it("keeps disk snapshots isolated across sessions", async () => {
    const first = await setup();
    const second = await setup();
    await first.call("TaskWrite", createArgs("First session"));
    await second.call("TaskWrite", createArgs("Second session"));
    assert.equal((await first.reload()).tasks[0].subject, "First session");
    assert.equal((await second.reload()).tasks[0].subject, "Second session");
    assert.equal(first.state().tasks[0].subject, "First session");
  });
});

it("preserves status during progress updates and clears optional fields through host validation", async () => {
  const h = await setup();
  await h.call("TaskWrite", createArgs("Task"));
  await h.call(
    "TaskWrite",
    updateArgs("1", { status: "in_progress", owner: "agent", metadata: { keep: null } }),
  );
  await h.call("TaskWrite", updateArgs("1", { progress: "Checked", owner: null }));
  assert.partialDeepStrictEqual(h.state().tasks[0], {
    status: "in_progress",
    progress: "Checked",
    metadata: { keep: null },
  });
  assert.ok(isRecord(h.state().tasks[0]) && !("owner" in h.state().tasks[0]));
});

async function setupCodemode({
  bind = true,
  snapshots = [],
  hook,
}: {
  bind?: boolean;
  snapshots?: readonly unknown[];
  hook?: ExtensionFactory;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-task-codemode-"));
  directories.push(directory);
  const faux = fauxProvider({ provider: "task-context-probe" });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(directory, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 0 },
    retry: { enabled: false },
    codemode: { mode: "only" },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: join(directory, "agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      registerExtension,
      ...(hook ? [hook] : []),
      createCodemodeExtension({ models: false }),
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const manager = SessionManager.inMemory(directory);
  const snapshotIds = snapshots.map((data) => manager.appendCustomEntry(TASKS_SNAPSHOT_TYPE, data));
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: join(directory, "agent"),
    modelRuntime,
    model: faux.getModel(),
    sessionManager: manager,
    settingsManager,
    resourceLoader,
    tools: ["TaskWrite", "TaskRead", "codemode"],
  });
  if (bind) await session.bindExtensions({});
  const requests: TranscriptContext["messages"][] = [];
  const record =
    (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
      requests.push(structuredClone(context.messages));
      return response;
    };
  async function call(name: string, args: JsonObject) {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await session.prompt(`Call ${name}`);
    const result = session.messages.findLast((message) => message.role === "toolResult");
    if (result?.role !== "toolResult") throw new Error("Missing tool result");
    assert.equal(result.toolName, name);
    return result;
  }
  const snapshotCount = () =>
    manager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === TASKS_SNAPSHOT_TYPE)
      .length;
  return { session, manager, faux, requests, record, call, snapshotIds, snapshotCount };
}

function expectAppendOnlyRequests(requests: readonly TranscriptContext["messages"][]): void {
  for (let index = 1; index < requests.length; index++) {
    const previous = requests[index - 1];
    assert.deepEqual(requests[index]?.slice(0, previous.length), previous);
  }
}

describe("task tools through the SDK lifecycle and mutable hooks", () => {
  const saved = makeState([makeTask("7")], 7);
  for (const readFirst of [true, false]) {
    it(`restores the SDK branch without binding extensions (${readFirst ? "read" : "write"} first)`, async () => {
      const h = await setupCodemode({ bind: false, snapshots: [snapshotOf(saved)] });
      try {
        if (readFirst) {
          const read = await h.call("TaskRead", {});
          assert.equal(read.isError, false);
          assert.partialDeepStrictEqual(read.details, { tasks: [{ id: "7" }] });
          assert.equal(h.snapshotCount(), 1);
        }
        const write = await h.call("TaskWrite", createArgs("Continue"));
        assert.equal(write.isError, false);
        assert.partialDeepStrictEqual(write.details, { outcomes: [{ id: "8" }] });
        const read = await h.call("TaskRead", { view: "details", ids: ["7", "8"] });
        assert.equal(read.isError, false);
        assert.partialDeepStrictEqual(read.details, {
          tasks: [saved.tasks[0], { id: "8", subject: "Continue" }],
        });
        assert.equal(h.snapshotCount(), 2);
        assert.deepEqual(
          replayFromBranch(h.manager.getBranch()),
          getTaskState(h.manager.getSessionId()),
        );
      } finally {
        h.session.dispose();
      }
    });
  }

  it("blocks repeated SDK access to an invalid snapshot until a valid branch is selected", async () => {
    const h = await setupCodemode({ bind: false, snapshots: [snapshotOf(saved), { version: 1 }] });
    try {
      for (const [name, args] of [
        ["TaskRead", {}],
        ["TaskWrite", createArgs("Blocked")],
        ["TaskRead", {}],
      ] as const) {
        const result = await h.call(name, args);
        assert.equal(result.isError, true);
        assert.partialDeepStrictEqual(result.details, { error: "ABORTED" });
        assert.equal(h.snapshotCount(), 2);
      }
      await h.session.navigateTree(h.snapshotIds[0]);
      const read = await h.call("TaskRead", {});
      assert.equal(read.isError, false);
      assert.partialDeepStrictEqual(read.details, { tasks: [{ id: "7" }] });
      const write = await h.call("TaskWrite", createArgs("Recovered"));
      assert.equal(write.isError, false);
      assert.partialDeepStrictEqual(write.details, { outcomes: [{ id: "8" }] });
      assert.equal(h.snapshotCount(), 3);
    } finally {
      h.session.dispose();
    }
  });

  it("revalidates mutated tool_call arguments before changing state or returning details", async () => {
    let subject = "  ";
    const h = await setupCodemode({
      snapshots: [snapshotOf(saved)],
      hook: (pi) => {
        pi.on("tool_call", (event) => {
          if (event.toolName === "TaskWrite" && "operations" in event.input) {
            const operations = event.input.operations;
            assert.ok(
              Array.isArray(operations) && isRecord(operations[0]) && isRecord(operations[0].task),
            );
            operations[0].task.subject = subject;
          } else if (event.toolName === "TaskRead" && "ids" in event.input) {
            event.input.ids = ["7", "7"];
          }
        });
      },
    });
    try {
      const write = await h.call("TaskWrite", createArgs("Valid before hook"));
      assert.equal(write.isError, true);
      assert.partialDeepStrictEqual(write.details, { error: "INVALID_ARGUMENTS" });
      const read = await h.call("TaskRead", { view: "details", ids: ["7"] });
      assert.equal(read.isError, true);
      assert.partialDeepStrictEqual(read.details, { error: "INVALID_ARGUMENTS" });
      assert.deepEqual(getTaskState(h.manager.getSessionId()), saved);
      assert.equal(h.snapshotCount(), 1);
      assert.deepEqual(replayFromBranch(h.manager.getBranch()), saved);

      subject = "Changed by hook";
      const changed = await h.call("TaskWrite", createArgs("Original subject"));
      assert.equal(changed.isError, false);
      assert.partialDeepStrictEqual(changed.details, { outcomes: [{ id: "8" }] });
      const state = replayFromBranch(h.manager.getBranch());
      assert.partialDeepStrictEqual(state.tasks, [saved.tasks[0], { id: "8", subject }]);
      assert.deepEqual(getTaskState(h.manager.getSessionId()), state);
      assert.equal(h.snapshotCount(), 2);
    } finally {
      h.session.dispose();
    }
  });
});

describe("task context through the real codemode sandbox", () => {
  it("exposes read and write types and flat errors to scripts in only mode", async () => {
    const h = await setupCodemode();
    try {
      const code = `
				const write = await tools.TaskWrite(${JSON.stringify(createArgs("Check the output"))});
				const id = write.outcomes[0].id;
				const read = await tools.TaskRead({view: "details", ids: [id]});
				const missing = await tools.TaskRead({view: "details", ids: [id, "99"]});
				const rejected = await tools.TaskWrite({operations: [
					{action: "delete", id}, {action: "delete", id: "99"}
				]});
				if ([write, write.active, read, missing, rejected, rejected.active].some(value => "ok" in value)
					|| read.tasks[0].subject !== "Check the output" || read.nextIds.length
					|| missing.error !== "NOT_FOUND" || missing.id !== "99" || "tasks" in missing
					|| rejected.error !== "NOT_FOUND" || rejected.index !== 1 || rejected.active.tasks[0].id !== id)
					throw new Error("Unexpected task results");
				text(await api("TaskRead"));
				text(await api("TaskWrite"));
			`;
      h.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      await h.session.prompt("Check the task API.");
      const wrapper = h.session.messages.find((message) => message.role === "toolResult");
      if (wrapper?.role !== "toolResult") throw new Error("Missing wrapper result");
      const output = wrapper.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      assert.equal(wrapper.isError, false, output);
      for (const field of [
        "nextAfterId?",
        "nextIds",
        "outcomes",
        "nextReady?",
        "index?",
        "STORAGE_ERROR",
      ])
        assert.ok(output.includes(field));
      assert.doesNotMatch(output, /\bok:|\bcode:/);
      assert.equal(
        h.manager
          .getBranch()
          .filter((entry) => entry.type === "custom" && entry.customType === TASKS_SNAPSHOT_TYPE)
          .length,
        1,
      );
    } finally {
      h.session.dispose();
    }
  });
  it("resolves batch-local refs in nested sandbox writes and replays numeric-only branch snapshots", async () => {
    const h = await setupCodemode();
    try {
      const args = {
        operations: [
          { action: "create", ref: "a", task: { subject: "a", description: "Requirements" } },
          {
            action: "create",
            ref: "b",
            task: { subject: "b", description: "Requirements", dependsOn: ["a"] },
          },
          { action: "update", id: "a", set: { status: "completed" } },
        ],
      };
      h.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("codemode", {
              code: `const result = await tools.TaskWrite(${JSON.stringify(args)});
								if ("error" in result || result.outcomes[0].ref !== "a" || result.outcomes[1].ref !== "b")
									throw new Error("Missing batch-local ref outcomes");
								text(result);`,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("done"),
      ]);
      await h.session.prompt("Run the prescribed task changes.");
      const wrapper = h.session.messages.find((message) => message.role === "toolResult");
      assert.partialDeepStrictEqual(wrapper, { isError: false });
      if (wrapper?.role !== "toolResult") throw new Error("Missing wrapper result");
      assert.equal(wrapper.nestedCalls?.calls.length, 1);
      assert.partialDeepStrictEqual(wrapper.nestedCalls?.calls[0], {
        name: "TaskWrite",
        status: "ok",
      });
      const before = structuredClone(getTaskState(h.manager.getSessionId()));
      assert.deepEqual(
        before.tasks.map((task) => task.dependsOn),
        [[], ["1"]],
      );
      assert.partialDeepStrictEqual(before.tasks, [
        { id: "1", subject: "a", status: "completed" },
        { id: "2", subject: "b" },
      ]);
      const snapshots = h.manager
        .getBranch()
        .filter((entry) => entry.type === "custom" && entry.customType === TASKS_SNAPSHOT_TYPE);
      assert.equal(snapshots.length, 1);
      assert.ok(snapshots[0]?.type === "custom" && isRecord(snapshots[0].data));
      assert.deepEqual(snapshots[0].data.tasks, before.tasks);
      for (const task of before.tasks) {
        assert.match(task.id, /^[1-9]\d*$/);
        assert.equal(
          task.dependsOn.every((id) => /^[1-9]\d*$/.test(id)),
          true,
        );
        assert.ok(!("ref" in task));
      }
      assert.deepEqual(replayFromBranch(h.manager.getBranch()), before);
    } finally {
      h.session.dispose();
    }
  });
  for (const mode of ["forward", "unknown"]) {
    it(`rejects ${mode} refs atomically in nested sandbox writes`, async () => {
      const h = await setupCodemode();
      try {
        const args = {
          operations: [
            ...createArgs("Rolled back").operations,
            {
              action: "create",
              task: { subject: "b", description: "Requirements", dependsOn: ["a"] },
            },
            ...(mode === "forward"
              ? [
                  {
                    action: "create",
                    ref: "a",
                    task: { subject: "a", description: "Requirements" },
                  },
                ]
              : []),
          ],
        };
        const before = structuredClone(getTaskState(h.manager.getSessionId()));
        h.faux.setResponses([
          fauxAssistantMessage(
            [
              fauxToolCall("codemode", {
                code: `text(await tools.TaskWrite(${JSON.stringify(args)}));`,
              }),
            ],
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("done"),
        ]);
        await h.session.prompt("Run the prescribed task changes.");
        const wrapper = h.session.messages.find((message) => message.role === "toolResult");
        if (wrapper?.role !== "toolResult") throw new Error("Missing wrapper result");
        assert.equal(wrapper.nestedCalls?.calls.length, 1);
        assert.partialDeepStrictEqual(wrapper.nestedCalls?.calls[0], {
          name: "TaskWrite",
          status: "error",
        });
        assert.deepEqual(getTaskState(h.manager.getSessionId()), before);
        assert.equal(
          h.manager
            .getBranch()
            .filter((entry) => entry.type === "custom" && entry.customType === TASKS_SNAPSHOT_TYPE)
            .length,
          0,
        );
        assert.deepEqual(replayFromBranch(h.manager.getBranch()), before);
      } finally {
        h.session.dispose();
      }
    });
  }
  for (const mode of ["direct", "nested", "silent", "failed", "truncated", "direct-then-nested"]) {
    it(`preserves request prefixes through ${mode} task writes`, async () => {
      const h = await setupCodemode();
      try {
        const call = (args: JsonObject, id: string) => {
          if (mode === "direct" || (mode === "direct-then-nested" && id === "first"))
            return fauxAssistantMessage([fauxToolCall("TaskWrite", args, { id })], {
              stopReason: "toolUse",
            });
          const reads =
            mode === "truncated" && id === "first"
              ? `for (let i = 0; i < ${NESTED_CALL_LIMITS.maxCalls}; i++) await tools.TaskRead({});`
              : "";
          const write = `const result = await tools.TaskWrite(${JSON.stringify(args)});`;
          const output =
            mode === "failed"
              ? 'throw new Error("After write");'
              : mode === "silent"
                ? ""
                : "text(result);";
          return fauxAssistantMessage(
            [fauxToolCall("codemode", { code: reads + write + output }, { id })],
            {
              stopReason: "toolUse",
            },
          );
        };
        h.faux.setResponses([
          h.record(call(createArgs("Tracked"), "first")),
          h.record(call(updateArgs("1", { progress: "Checkpoint" }), "second")),
          h.record(fauxAssistantMessage("done")),
        ]);
        await h.session.prompt("Run the prescribed task changes.");
        assert.equal(h.requests.length, 3);
        assert.equal(getTaskState(h.manager.getSessionId()).tasks[0].progress, "Checkpoint");
        expectAppendOnlyRequests(h.requests);
        if (mode === "truncated") {
          const first = h.session.messages.find(
            (message) => message.role === "toolResult" && message.toolCallId === "first",
          );
          assert.partialDeepStrictEqual(first, { nestedCalls: { complete: false } });
          if (first?.role !== "toolResult") throw new Error("Missing wrapper result");
          assert.equal(
            first.nestedCalls?.calls.some((call) => call.name === "TaskWrite"),
            false,
          );
        }
      } finally {
        h.session.dispose();
      }
    });
  }
  it("restores nested task requirements after real compaction and keeps them through later tool calls", async () => {
    const h = await setupCodemode();
    try {
      h.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("codemode", {
              code: `text(await tools.TaskWrite(${JSON.stringify({ operations: [{ action: "create", task: { subject: "Continue work", description: "Preserve requirements", status: "in_progress", progress: "Before compaction" } }] })}));`,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("ready"),
      ]);
      await h.session.prompt("Create the task.");
      const baseline = buildTaskContext(getTaskState(h.manager.getSessionId()));
      if (!baseline) throw new Error("Missing task baseline");
      h.faux.setResponses([fauxAssistantMessage("Earlier work was compacted.")]);
      await h.session.compact();
      h.faux.setResponses([
        h.record(
          fauxAssistantMessage(
            [fauxToolCall("codemode", { code: 'text("Unrelated tool round trip");' })],
            {
              stopReason: "toolUse",
            },
          ),
        ),
        h.record(
          fauxAssistantMessage(
            [
              fauxToolCall("codemode", {
                code: `text(await tools.TaskWrite(${JSON.stringify(updateArgs("1", { progress: "After compaction" }))}));`,
              }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        h.record(fauxAssistantMessage("done")),
      ]);
      await h.session.prompt("Continue the task.");
      assert.equal(h.requests.length, 3);
      for (const request of h.requests)
        assert.ok(
          request.some(
            (message) =>
              message.role === "user" &&
              isDeepStrictEqual(message.content, [{ type: "text", text: baseline }]),
          ),
        );
      expectAppendOnlyRequests(h.requests);
      assert.equal(getTaskState(h.manager.getSessionId()).tasks[0].progress, "After compaction");
    } finally {
      h.session.dispose();
    }
  });
});
