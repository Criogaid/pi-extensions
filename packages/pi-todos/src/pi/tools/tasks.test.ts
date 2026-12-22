import "../../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeToolOutput, renderToolOutputType } from "@earendil-works/pi-codemode/declarations";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import {
  createMockCtx,
  createMockPi,
  makeState,
  makeTask,
  makeTheme,
} from "../../fixtures.testing.ts";
import { formatTaskDetails } from "../render/format.ts";
import { decodeSnapshot, TASKS_SNAPSHOT_VERSION } from "../persistence.ts";
import { isRecord, LIMITS, parseRead, parseWrite, TaskError } from "../schema.ts";
import { failSession, getTaskState, setForeground, setTaskState } from "../store.ts";
import { registerTasksCommand } from "../commands/tasks.ts";
import { registerTaskTools } from "./tasks.ts";

const create = {
  operations: [
    { action: "create", task: { subject: "Build", description: "Keep all requirements" } },
  ],
};
function setup() {
  const { pi, captured } = createMockPi();
  registerTaskTools(pi);
  function tool(name: string) {
    const tool = captured.tools.get(name);
    if (!tool) throw new Error(name);
    return tool;
  }
  async function execute(name: string, input: unknown = {}, sessionId = "test-session") {
    const definition = tool(name);
    const params = definition.prepareArguments ? definition.prepareArguments(input) : input;
    const result = await definition.execute(
      "call",
      params,
      undefined,
      undefined,
      createMockCtx({ sessionId }),
    );
    if (!definition.outputSchema) throw new Error("missing output schema");
    assert.equal(Value.Check(definition.outputSchema, result.structuredContent), true);
    assert.deepEqual(result.details, result.structuredContent);
    assert.deepEqual(result.content, [
      { type: "text", text: JSON.stringify(result.structuredContent) },
    ]);
    assert.ok(isRecord(result.structuredContent) && !("ok" in result.structuredContent));
    if (isRecord(result.structuredContent.active))
      assert.ok(!("ok" in result.structuredContent.active));
    return result;
  }
  return { pi, captured, tool, execute };
}
describe("task tool boundaries", () => {
  for (const name of ["TaskRead", "TaskWrite"]) {
    it(`declares flat errors in the summary and rendered type for ${JSON.stringify(name)}`, () => {
      const schema = setup().tool(name).outputSchema;
      if (!isRecord(schema)) throw new Error("Missing output schema");
      const summary = describeToolOutput(name, schema);
      const type = renderToolOutputType(schema);
      for (const output of [summary, type]) {
        assert.ok(output);
        assert.ok(output.includes("error"));
        assert.ok(output.includes("index?"));
        assert.ok(output.includes("active?"));
        assert.ok(output.includes(name === "TaskRead" ? "nextAfterId?" : "nextReady?"));
        assert.doesNotMatch(output, /\bok\b|\bcode\b/);
      }
      assert.ok(type.includes('"STORAGE_ERROR"'));
      for (const error of ["unknown", { code: "not_found" }]) {
        assert.equal(Value.Check(schema, { error, field: "id", message: "Missing" }), false);
      }
    });
  }
  it("guides TaskWrite callers to record why they skipped planned work", () => {
    const guidelines = setup().tool("TaskWrite").promptGuidelines ?? [];
    const skipGuidelines = guidelines.filter((line) => /\bskipped\b/.test(line));
    assert.equal(skipGuidelines.length, 1);
    assert.match(skipGuidelines[0], /\bTaskWrite\b.*\bskipped\b.*\bskipReason\b/);
    assert.match(skipGuidelines[0], /\bunblocks its dependents\b/);
  });
  it("declares permission hints on both registered tools", () => {
    const { tool } = setup();
    assert.deepEqual(tool("TaskRead").annotations, {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(tool("TaskWrite").annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
  });
  it("registers only the two sequential tools and persists once before publication", async () => {
    const { pi, captured, execute } = setup();
    assert.deepEqual([...captured.tools.keys()].sort(), ["TaskRead", "TaskWrite"]);
    for (const tool of captured.tools.values()) assert.equal(tool.executionMode, "sequential");
    pi.appendEntry.mock.mockImplementation((_type, data) => {
      assert.deepEqual(getTaskState("test-session").tasks, []);
      assert.equal(decodeSnapshot(data).tasks.length, 2);
    });
    await execute("TaskWrite", { operations: [...create.operations, ...create.operations] });
    assert.equal(pi.appendEntry.mock.callCount(), 1);
    assert.deepEqual(
      getTaskState("test-session").tasks.map((task) => task.id),
      ["1", "2"],
    );
  });
  it("returns bounded recovery data and changes nothing on a failed batch", async () => {
    const { execute, pi } = setup();
    const result = await execute("TaskWrite", {
      operations: [...create.operations, { action: "update", id: "99", set: {} }],
    });
    assert.equal(result.isError, true);
    assert.partialDeepStrictEqual(result.details, {
      error: "NOT_FOUND",
      field: "id",
      index: 1,
      id: "99",
      active: { tasks: [], total: 0 },
    });
    assert.equal(pi.appendEntry.mock.callCount(), 0);
  });
  it("unblocks a dependent on skip and restores the block on reopen while preserving task details", async () => {
    const { execute, pi } = setup();
    const skipReason = "Covered elsewhere";
    const progress = "Prototype built";
    const created = await execute("TaskWrite", {
      operations: [
        {
          action: "create",
          ref: "prerequisite",
          task: { ...create.operations[0].task, progress },
        },
        { action: "create", task: { ...create.operations[0].task, dependsOn: ["prerequisite"] } },
      ],
    });
    assert.partialDeepStrictEqual(created.structuredContent, {
      active: { tasks: [{ id: "1" }, { id: "2", blockedBy: ["1"] }], total: 2 },
      nextReady: { id: "1" },
    });
    const skipped = await execute("TaskWrite", {
      operations: [{ action: "update", id: "1", set: { status: "skipped", skipReason } }],
    });
    assert.equal(skipped.isError, false);
    assert.partialDeepStrictEqual(skipped.structuredContent, {
      active: { tasks: [{ id: "2", blockedBy: [] }], total: 1 },
      nextReady: { id: "2" },
    });
    assert.equal(pi.appendEntry.mock.callCount(), 2);
    assert.partialDeepStrictEqual(pi.appendEntry.mock.calls[1].arguments[1], {
      version: 2,
      tasks: [
        { id: "1", status: "skipped", skipReason, progress },
        { id: "2", dependsOn: ["1"] },
      ],
    });
    const all = await execute("TaskRead", { scope: "all" });
    assert.equal(all.isError, false);
    assert.partialDeepStrictEqual(all.structuredContent, {
      tasks: [
        { id: "1", status: "skipped" },
        { id: "2", status: "pending" },
      ],
      total: 2,
    });
    assert.ok(isRecord(all.structuredContent) && Array.isArray(all.structuredContent.tasks));
    assert.ok(!Object.hasOwn(all.structuredContent.tasks[0], "skipReason"));
    const details = await execute("TaskRead", { view: "details", ids: ["1"] });
    assert.equal(details.isError, false);
    assert.partialDeepStrictEqual(details.structuredContent, {
      tasks: [{ id: "1", status: "skipped", skipReason, progress }],
    });
    const reopened = await execute("TaskWrite", {
      operations: [{ action: "update", id: "1", set: { status: "in_progress" } }],
    });
    assert.equal(reopened.isError, false);
    assert.partialDeepStrictEqual(reopened.structuredContent, {
      active: {
        tasks: [
          { id: "1", status: "in_progress" },
          { id: "2", blockedBy: ["1"] },
        ],
        total: 2,
      },
    });
    assert.ok(isRecord(reopened.structuredContent));
    assert.ok(!("nextReady" in reopened.structuredContent));
    const saved = decodeSnapshot(pi.appendEntry.mock.calls[2].arguments[1]);
    assert.equal(saved.tasks[0].progress, progress);
    assert.ok(!Object.hasOwn(saved.tasks[0], "skipReason"));
  });
  it("saves a start with a pending prerequisite and returns that prerequisite as next ready", async () => {
    const { execute, pi } = setup();
    const started = await execute("TaskWrite", {
      operations: [
        { ...create.operations[0], ref: "prerequisite" },
        {
          action: "create",
          task: {
            ...create.operations[0].task,
            status: "in_progress",
            dependsOn: ["prerequisite"],
          },
        },
      ],
    });
    assert.equal(started.isError, false);
    assert.partialDeepStrictEqual(started.structuredContent, {
      active: {
        tasks: [
          { id: "1", status: "pending" },
          { id: "2", status: "in_progress", blockedBy: ["1"] },
        ],
      },
      nextReady: { id: "1" },
    });
    const saved = decodeSnapshot(pi.appendEntry.mock.calls[0].arguments[1]);
    assert.deepEqual(
      saved.tasks.map(({ status }) => status),
      ["pending", "in_progress"],
    );
  });
  it("returns the allocated ID and leaves storage untouched when a skip reason is missing", async () => {
    const { execute, pi } = setup();
    const failure = await execute("TaskWrite", {
      operations: [
        create.operations[0],
        {
          action: "create",
          task: { ...create.operations[0].task, status: "skipped", progress: "Working" },
        },
      ],
    });
    assert.equal(failure.isError, true);
    assert.partialDeepStrictEqual(failure.structuredContent, {
      error: "INVALID_ARGUMENTS",
      field: "skipReason",
      id: "2",
      index: 1,
    });
    assert.equal(pi.appendEntry.mock.callCount(), 0);
    assert.deepEqual(getTaskState("test-session").tasks, []);
  });
  it("identifies a duplicate ref in the second operation", async () => {
    const { execute, pi } = setup();
    const operation = { ...create.operations[0], ref: "duplicate" };
    const result = await execute("TaskWrite", { operations: [operation, operation] });
    assert.equal(result.isError, true);
    assert.partialDeepStrictEqual(result.structuredContent, {
      error: "INVALID_ARGUMENTS",
      index: 1,
    });
    assert.equal(pi.appendEntry.mock.callCount(), 0);
  });
  it("saves nothing for reads, failures, and net no-ops", async () => {
    const { execute, pi } = setup();
    await execute("TaskWrite", create);
    await execute("TaskRead");
    await execute("TaskRead", { view: "details", ids: ["1"] });
    await execute("TaskRead", { view: "details", ids: ["99"] });
    const noop = await execute("TaskWrite", {
      operations: [{ action: "update", id: "1", set: {} }],
    });
    assert.partialDeepStrictEqual(noop.details, {
      changed: false,
      outcomes: [{ action: "update", id: "1", changed: false }],
    });
    assert.equal(pi.appendEntry.mock.callCount(), 1);
  });
  it("leaves live state unchanged when persistence fails and reports an uncertain durable outcome", async () => {
    const { execute, pi } = setup();
    const state = makeState([makeTask()]);
    setTaskState("test-session", state);
    pi.appendEntry.mock.mockImplementation(() => {
      throw new Error("disk full");
    });
    const result = await execute("TaskWrite", create);
    assert.equal(result.isError, true);
    assert.partialDeepStrictEqual(result.details, {
      error: "STORAGE_ERROR",
      field: "snapshot",
      message:
        "snapshot: persistence failed. In-memory task state unchanged. Disk state uncertain. Reload the session and verify before retrying creates.",
      active: { total: 1 },
    });
    assert.equal(getTaskState("test-session"), state);
  });
  it("blocks reads and writes after restoration fails, without reporting an empty plan", async () => {
    const { execute, pi } = setup();
    failSession("test-session", new Error("old snapshot"));
    for (const [name, input] of [
      ["TaskWrite", create],
      ["TaskRead", {}],
    ] as const) {
      const result = await execute(name, input);
      assert.partialDeepStrictEqual(result.details, { error: "ABORTED" });
      assert.ok(isRecord(result.details) && !("active" in result.details));
    }
    assert.equal(pi.appendEntry.mock.callCount(), 0);
  });
  it("isolates simultaneous child writes and preserves every allocation", async () => {
    const { execute } = setup();
    await Promise.all([
      execute("TaskWrite", create, "parent"),
      execute("TaskWrite", create, "child"),
      execute("TaskWrite", create, "parent"),
    ]);
    assert.deepEqual(
      getTaskState("parent").tasks.map((task) => task.id),
      ["1", "2"],
    );
    assert.deepEqual(
      getTaskState("child").tasks.map((task) => task.id),
      ["1"],
    );
  });
  it("counts the details envelope and nextIds at the exact serialized boundary", async () => {
    const { execute } = setup();
    const ids = ["1", "2", "3"];
    const query = { view: "details", ids };
    const tasks = ids.map((id) => makeTask(id, { metadata: { data: "x".repeat(11_000) } }));
    setTaskState("test-session", makeState(tasks));
    const initial = await execute("TaskRead", query);
    assert.partialDeepStrictEqual(initial.details, { nextIds: ["3"] });
    const padding = LIMITS.outputBytes - Buffer.byteLength(JSON.stringify(initial.details));
    for (const extra of [0, 1]) {
      const second = makeTask("2", { metadata: { data: "x".repeat(11_000 + padding + extra) } });
      setTaskState("test-session", makeState([tasks[0], second, tasks[2]]));
      const page = await execute("TaskRead", query);
      assert.partialDeepStrictEqual(page.details, { nextIds: extra ? ["2", "3"] : ["3"] });
      if (!extra) assert.equal(Buffer.byteLength(JSON.stringify(page.details)), LIMITS.outputBytes);
    }
  });
  it("keeps maximal write feedback within the result budget", async () => {
    const { execute } = setup();
    const result = await execute("TaskWrite", {
      operations: Array.from({ length: LIMITS.operations }, () => ({
        action: "create",
        task: { subject: "x".repeat(LIMITS.subjectChars), description: "Details" },
      })),
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= LIMITS.outputBytes);
  });
  it("saves the allocated ID when a batch creates and deletes the same task", async () => {
    const { execute, pi } = setup();
    const result = await execute("TaskWrite", {
      operations: [
        { ...create.operations[0], ref: "temporary" },
        { action: "delete", id: "temporary" },
      ],
    });
    assert.partialDeepStrictEqual(result.details, { changed: true, active: { tasks: [] } });
    assert.equal(pi.appendEntry.mock.callCount(), 1);
    const [, snapshot] = pi.appendEntry.mock.calls[0].arguments;
    assert.deepEqual(decodeSnapshot(snapshot), makeState([], 1));
    const next = await execute("TaskWrite", create);
    assert.partialDeepStrictEqual(next.details, { outcomes: [{ id: "2" }] });
  });
});
describe("write operation validation paths", () => {
  for (const { name, operation, field } of [
    {
      name: "invalid update status",
      operation: { action: "update", id: "1", set: { status: "deleted" } },
      field: "set/status",
    },
    {
      name: "unknown update field",
      operation: { action: "update", id: "1", set: { title: "Task" } },
      field: "set/title",
    },
    { name: "numeric update ID", operation: { action: "update", id: 1, set: {} }, field: "id" },
    {
      name: "long update subject",
      operation: { action: "update", id: "1", set: { subject: "x".repeat(241) } },
      field: "set/subject",
    },
    { name: "extra delete set", operation: { action: "delete", id: "1", set: {} }, field: "set" },
    {
      name: "missing create description",
      operation: { action: "create", task: { subject: "Task" } },
      field: "task",
    },
    {
      name: "invalid create ref",
      operation: { action: "create", ref: "1a", task: { subject: "Task", description: "Details" } },
      field: "ref",
    },
  ]) {
    it(`reports the real field for ${name} at operation 1`, () => {
      assert.throws(() => parseWrite({ operations: [...create.operations, operation] }), {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field: `write/operations/1/${field}`,
        message: /^(?!.*required properties.*task)/,
      });
    });
  }

  for (const operation of [
    { action: "remove" },
    {},
    { action: 5 },
    { action: "constructor" },
    { action: "__proto__" },
  ]) {
    it(`reports an invalid action at operation 1: ${JSON.stringify(operation)}`, () => {
      assert.throws(() => parseWrite({ operations: [...create.operations, operation] }), {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field: "write/operations/1/action",
        message:
          "write/operations/1/action: must be one of create, update, delete. Task state unchanged.",
      });
    });
  }

  it("preserves valid operations from every branch", () => {
    const input = {
      operations: [
        ...create.operations,
        { action: "update", id: "1", set: { status: "completed" } },
        { action: "delete", id: "2" },
      ],
    };
    assert.deepEqual(parseWrite(input), input);
  });

  it("reports the first invalid operation before later failures", () => {
    assert.throws(
      () =>
        parseWrite({
          operations: [
            { action: "update", id: "1", set: { status: "deleted" } },
            { action: "remove" },
          ],
        }),
      {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field: "write/operations/0/set/status",
        message: /^(?!.*required properties.*task)/,
      },
    );
  });

  for (const operation of [null, "update"]) {
    it(`rejects a non-object operation without crashing: ${JSON.stringify(operation)}`, () => {
      assert.throws(() => parseWrite({ operations: [...create.operations, operation] }), {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
      });
    });
  }

  for (const { input, field } of [
    { input: { ...create, extra: true }, field: "write/extra" },
    { input: { operations: [] }, field: "write/operations" },
    {
      input: { operations: Array.from({ length: 51 }, () => create.operations[0]) },
      field: "write/operations",
    },
  ]) {
    it(`reports the envelope field ${field} for ${JSON.stringify(input)}`, () => {
      assert.throws(() => parseWrite(input), {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field,
      });
    });
  }
});

describe("strict arguments without coercion", () => {
  for (const { parse, input, field } of [
    { parse: parseWrite, input: { ...create, extra: true }, field: "write/extra" },
    {
      parse: parseWrite,
      input: {
        operations: [...create.operations, { action: "update", id: "1", set: { title: "Task" } }],
      },
      field: "write/operations/1/set/title",
    },
    {
      parse: parseWrite,
      input: {
        operations: [
          { action: "create", task: { subject: "Task", description: "Details", extra: true } },
        ],
      },
      field: "write/operations/0/task/extra",
    },
    {
      parse: parseWrite,
      input: { operations: [{ action: "delete", id: "1", set: {} }] },
      field: "write/operations/0/set",
    },
    { parse: parseRead, input: { bogus: 1 }, field: "query/bogus" },
  ]) {
    it(`reports an unknown field at ${field} in plain language`, () => {
      const run = () => parse(input);
      assert.throws(run, {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field,
        message: new RegExp(`${field}: is not an allowed field`),
      });
      assert.throws(run, { message: /^(?!.*schema is false)/ });
    });
  }
  for (const value of [
    { task: { subject: "x", description: "y" } },
    { operations: [] },
    { operations: [{ action: "update", id: 1, set: {} }] },
    { operations: [{ action: "update", id: " #1 ", set: {} }] },
    { operations: [{ action: "update", taskId: "1", set: {} }] },
    { operations: [{ action: "delete", id: "1", set: {} }] },
    { operations: [{ action: "create", task: { subject: " ", description: "y" } }] },
    { operations: [{ action: "update", id: "1", set: { status: "deleted" } }] },
    { operations: [{ action: "update", id: "1", set: { addBlockedBy: ["2"] } }] },
    { operations: [{ action: "update", id: "1", set: { metadata: { value: NaN } } }] },
    { operations: [{ action: "update", id: "2", set: { dependsOn: ["1", "1"] } }] },
  ]) {
    it(`rejects invalid write ${JSON.stringify(value)}`, () =>
      assert.throws(() => parseWrite(value)));
  }
  for (const value of [
    { view: "details" },
    { ids: ["1"] },
    { view: "details", ids: ["1"], scope: "all" },
    { view: "details", ids: ["1"], afterId: "1" },
    { view: "details", ids: ["1", "1"] },
    { view: "summary", afterId: 2 },
    { taskId: "1" },
  ]) {
    it(`rejects invalid read ${JSON.stringify(value)}`, () =>
      assert.throws(() => parseRead(value)));
  }
  for (const { name, values } of [
    { name: "sparse array", values: new Array<string>(2) },
    { name: "array with extra keys", values: Object.assign(["saved"], { extra: "lost" }) },
    {
      name: "array hole balanced by an extra key",
      values: Object.assign(new Array<string>(1), { extra: "lost" }),
    },
  ]) {
    it(`rejects a ${name} in nested metadata without saving or publishing a batch`, async () => {
      const { execute, pi } = setup();
      await execute("TaskWrite", create);
      const before = getTaskState("test-session");
      await assert.rejects(
        execute("TaskWrite", {
          operations: [
            ...create.operations,
            { action: "update", id: "1", set: { metadata: { nested: { values } } } },
          ],
        }),
        { code: "INVALID_ARGUMENTS" },
      );
      assert.equal(getTaskState("test-session"), before);
      assert.equal(pi.appendEntry.mock.callCount(), 1);
    });
  }
  it("preserves dense metadata arrays including empty arrays and explicit nulls across JSON snapshots", async () => {
    const { execute, pi } = setup();
    const metadata = { values: [[], [null, null], ["saved", true, 3, { nested: [] }]] };
    await execute("TaskWrite", {
      operations: [
        { action: "create", task: { subject: "Arrays", description: "Keep metadata", metadata } },
      ],
    });
    const snapshot = pi.appendEntry.mock.calls[0].arguments[1];
    assert.deepEqual(
      decodeSnapshot(JSON.parse(JSON.stringify(snapshot))),
      getTaskState("test-session"),
    );
    assert.deepEqual(getTaskState("test-session").tasks[0].metadata, metadata);
  });
  it("rejects cyclic metadata without recursion failure", () => {
    const value: { nested?: unknown } = {};
    value.nested = value;
    assert.throws(
      () => parseWrite({ operations: [{ action: "update", id: "1", set: { metadata: value } }] }),
      /JSON/,
    );
  });
});
it("sanitizes task result rendering without reading live state", async () => {
  const { execute, tool } = setup();
  const result = await execute("TaskWrite", {
    operations: [{ action: "create", task: { subject: "x\u001b[31m", description: "Details" } }],
  });
  const render = tool("TaskWrite").renderResult;
  if (!render) throw new Error("missing renderer");
  const context = { isError: false } as Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];
  const text = render(result, { expanded: true, isPartial: false }, makeTheme() as Theme, context)
    .render(1000)
    .join("\n");
  assert.ok(!text.includes("\u001b"));
});
for (const args of ["", " \t\n "]) {
  it(`makes completed tasks discoverable through the human command with ${JSON.stringify(args)}`, async () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState([makeTask("1", { status: "completed", metadata: { _internal: true } })]),
    );
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    // The command uses only the shared ExtensionContext fields supplied by this fixture.
    await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
    assert.ok(
      ctx.ui.notify.mock.calls.some(
        ({ arguments: [message, level] }) => message.includes("#1") && level === "info",
      ),
    );
  });
}

describe("human command completions", () => {
  it("returns all foreground tasks with labels and statuses for an empty prefix", () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState("background", makeState([makeTask("99")]));
    setTaskState(
      "foreground",
      makeState([
        makeTask("1"),
        makeTask("2", { status: "in_progress" }),
        makeTask("3", { status: "completed" }),
      ]),
    );
    setForeground("foreground");
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    assert.deepEqual(command.getArgumentCompletions(""), [
      { value: "1", label: "#1 Task 1", description: "pending" },
      { value: "2", label: "#2 Task 2", description: "in_progress" },
      { value: "3", label: "#3 Task 3", description: "completed" },
    ]);
  });

  for (const { prefix, ids } of [
    { prefix: "1", ids: ["1", "10", "11"] },
    { prefix: "#2", ids: ["2"] },
    { prefix: " \t#2\n ", ids: ["2"] },
  ]) {
    it(`filters task IDs for prefix ${prefix}`, () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      setTaskState(
        "test-session",
        makeState([makeTask("1"), makeTask("2"), makeTask("10"), makeTask("11")]),
      );
      setForeground("test-session");
      const command = captured.commands.get("tasks");
      if (!command?.getArgumentCompletions) throw new Error("missing command completions");
      assert.deepEqual(
        command.getArgumentCompletions(prefix),
        ids.map((id) => ({ value: id, label: `#${id} Task ${id}`, description: "pending" })),
      );
    });
  }

  it("sanitizes terminal escapes and newlines in completion labels", () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState([makeTask("1", { subject: "Build\u001b[31m red\u001b[0m\nnext" })]),
    );
    setForeground("test-session");
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    assert.deepEqual(command.getArgumentCompletions(""), [
      { value: "1", label: "#1 Build red next", description: "pending" },
    ]);
  });

  it("caps completions at the summary item limit", () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState(Array.from({ length: 25 }, (_, index) => makeTask(String(index + 1)))),
    );
    setForeground("test-session");
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    assert.deepEqual(
      command.getArgumentCompletions(""),
      Array.from({ length: LIMITS.summaryItems }, (_, index) => ({
        value: String(index + 1),
        label: `#${index + 1} Task ${index + 1}`,
        description: "pending",
      })),
    );
  });

  for (const { name, tasks, prefix } of [
    { name: "no matching task", tasks: [makeTask()], prefix: "99" },
    { name: "an empty plan", tasks: [], prefix: "" },
  ]) {
    it(`returns null for ${name}`, () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      setTaskState("test-session", makeState(tasks));
      setForeground("test-session");
      const command = captured.commands.get("tasks");
      if (!command?.getArgumentCompletions) throw new Error("missing command completions");
      assert.equal(command.getArgumentCompletions(prefix), null);
    });
  }

  it("returns null when foreground restoration failed", () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setForeground("test-session");
    failSession("test-session", new Error("old snapshot"));
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    assert.equal(command.getArgumentCompletions(""), null);
  });
});

it("rejects long combining sequences before they can make summary pagination stall", () => {
  assert.throws(() =>
    parseWrite({
      operations: [
        {
          action: "create",
          task: { subject: `x${"\u0301".repeat(LIMITS.subjectChars)}`, description: "Details" },
        },
      ],
    }),
  );
});

it("rejects explicit undefined fields instead of erasing stored requirements", () => {
  assert.throws(() =>
    parseWrite({ operations: [{ action: "update", id: "1", set: { description: undefined } }] }),
  );
});

describe("ref argument validation", () => {
  for (const ref of [
    "",
    "1abc",
    "_abc",
    "-abc",
    "a b",
    "a.b",
    "é",
    "A".repeat(LIMITS.refChars + 1),
  ]) {
    it(`rejects invalid ref ${JSON.stringify(ref)} in declarations, dependencies, and targets`, () => {
      for (const operation of [
        { action: "create", ref, task: { subject: "A", description: "Details" } },
        { action: "create", task: { subject: "B", description: "Details", dependsOn: [ref] } },
        { action: "update", id: "1", set: { dependsOn: [ref] } },
        { action: "update", id: ref, set: {} },
        { action: "delete", id: ref },
      ]) {
        assert.throws(() => parseWrite({ operations: [operation] }), { code: "INVALID_ARGUMENTS" });
      }
    });
  }

  for (const ref of ["A".repeat(LIMITS.refChars), "Build_A-1"]) {
    it(`accepts ref ${JSON.stringify(ref)} as an update and delete target`, () => {
      const operations = [
        { action: "create", ref, task: { subject: "A", description: "Details" } },
        { action: "update", id: "1", set: { dependsOn: [ref] } },
        { action: "update", id: ref, set: {} },
        { action: "delete", id: ref },
      ];
      assert.deepEqual(parseWrite({ operations }).operations, operations);
    });
  }
});

it("persists only numeric dependency IDs after resolving batch refs", async () => {
  const { execute, pi } = setup();
  const result = await execute("TaskWrite", {
    operations: [
      { action: "create", ref: "A", task: { subject: "A", description: "Details" } },
      {
        action: "create",
        ref: "B",
        task: { subject: "B", description: "Details", dependsOn: ["A"] },
      },
    ],
  });
  assert.notEqual(result.isError, true);
  assert.equal(pi.appendEntry.mock.callCount(), 1);
  const snapshot = JSON.parse(JSON.stringify(pi.appendEntry.mock.calls[0].arguments[1]));
  const restored = decodeSnapshot(snapshot);
  assert.deepEqual(restored, getTaskState("test-session"));
  assert.deepEqual(
    restored.tasks.map(({ dependsOn }) => dependsOn),
    [[], ["1"]],
  );
  for (const task of snapshot.tasks) assert.ok(isRecord(task) && !("ref" in task));
});

describe("human command failures", () => {
  for (const args of ["", "1", "#1", "invalid"]) {
    it(`reports a failed session once before handling ${JSON.stringify(args)}`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      failSession("test-session", new Error("x"));
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      assert.equal(
        await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]),
        undefined,
      );
      assert.equal(ctx.ui.notify.mock.callCount(), 1);
      const [message, level] = ctx.ui.notify.mock.calls[0].arguments;
      assert.match(message, /restoration failed/);
      assert.equal(level, "error");
    });
  }

  for (const args of ["", " \t\n "]) {
    it(`handles an empty session with blank argument ${JSON.stringify(args)}`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
      assert.deepEqual(
        ctx.ui.notify.mock.calls.map((call) => call.arguments),
        [["No tasks yet.", "info"]],
      );
    });
  }

  for (const kind of ["task", "unexpected"]) {
    it(`handles a ${JSON.stringify(kind)} error from state access`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      const error =
        kind === "task"
          ? new TaskError("ABORTED", "session", "bad\u001b[31mstate")
          : new Error("unexpected");
      ctx.sessionManager.getSessionId.mock.mockImplementation(() => {
        throw error;
      });
      const result = command.handler("", ctx as unknown as Parameters<typeof command.handler>[1]);
      if (kind === "task") {
        assert.equal(await result, undefined);
        assert.deepEqual(
          ctx.ui.notify.mock.calls.map((call) => call.arguments),
          [["session: badstate. Task state unchanged.", "error"]],
        );
      } else {
        await assert.rejects(result, (caught) => caught === error);
        assert.equal(ctx.ui.notify.mock.callCount(), 0);
      }
    });
  }
});

describe("human command arguments", () => {
  it("shows a skipped task's reason for /tasks <id>", async () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState([makeTask("3", { status: "skipped", skipReason: "Covered elsewhere" })]),
    );
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    // The command only uses the fields shared by command and tool contexts.
    await command.handler("3", ctx as unknown as Parameters<typeof command.handler>[1]);
    assert.deepEqual(
      ctx.ui.notify.mock.calls.map((call) => call.arguments),
      [
        [
          "» #3 Task 3 [skipped]\n  description: Details 3\n  skipReason: Covered elsewhere",
          "info",
        ],
      ],
    );
  });

  for (const args of ["3", "#3", " \t3\n ", " \t#3\n "]) {
    it(`shows the selected task and only open blockers for ${JSON.stringify(args)}`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      const task = makeTask("3", {
        subject: "Selected",
        description: "Full requirements",
        progress: "Ready",
        owner: "agent",
        dependsOn: ["1", "2"],
      });
      setTaskState(
        "test-session",
        makeState([makeTask("1", { status: "completed" }), makeTask("2"), task]),
      );
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
      assert.deepEqual(
        ctx.ui.notify.mock.calls.map((call) => call.arguments),
        [[formatTaskDetails(task, ["2"]), "info"]],
      );
    });
  }

  for (const empty of [false, true]) {
    it(`reports unknown IDs with an empty plan=${JSON.stringify(empty)}`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      setTaskState("test-session", makeState(empty ? [] : [makeTask()]));
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      for (const args of ["99", " \t#99\n "]) {
        ctx.ui.notify.mock.resetCalls();
        await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
        assert.deepEqual(
          ctx.ui.notify.mock.calls.map((call) => call.arguments),
          [["Task #99 does not exist.", "error"]],
        );
      }
    });
  }

  for (const args of [
    "0",
    "#0",
    "01",
    "#01",
    "-1",
    "+1",
    "1.0",
    "1e2",
    "#",
    "##1",
    "# 1",
    "1 2",
    "1\n2",
    "help",
    "１",
  ]) {
    it(`rejects invalid argument ${JSON.stringify(args)} before the empty-plan path`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
      assert.deepEqual(
        ctx.ui.notify.mock.calls.map((call) => call.arguments),
        [["Usage: /tasks [id] — list all tasks, or show one task's details.", "error"]],
      );
    });
  }

  for (const args of ["", " \t ", "1", "#1", "invalid"]) {
    it(`requires UI before accessing failed state or handling ${JSON.stringify(args)}`, async () => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      failSession("test-session", new Error("x"));
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: false });
      await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
      assert.deepEqual(
        ctx.ui.notify.mock.calls.map((call) => call.arguments),
        [["/tasks requires interactive mode", "error"]],
      );
    });
  }
});

describe("write JSON and code-point boundaries", () => {
  it("accepts exactly 32 container levels and rejects the next level", () => {
    let metadata: Record<string, unknown> = {};
    // The request, operations array, operation, and task add four levels to the 28 in metadata, for a total of 32.
    for (let level = 1; level < 28; level++) metadata = { nested: metadata };
    const request = (value: unknown) => ({
      operations: [
        { action: "create", task: { subject: "Task", description: "Details", metadata: value } },
      ],
    });
    assert.deepEqual(parseWrite(request(metadata)), request(metadata));
    assert.throws(() => parseWrite(request({ nested: metadata })), {
      code: "INVALID_ARGUMENTS",
      constructor: TaskError,
    });
  });

  for (const value of [
    new (class Metadata {})(),
    new Date(0),
    new Map(),
    Object.create({ inherited: true }),
  ]) {
    it(`rejects non-JSON metadata prototypes: ${JSON.stringify(value)}`, () => {
      assert.throws(
        () =>
          parseWrite({ operations: [{ action: "update", id: "1", set: { metadata: { value } } }] }),
        {
          constructor: TaskError,
          message: /JSON objects and arrays/,
        },
      );
    });
  }

  for (const value of [{}, Object.create(null)]) {
    it(`accepts ${Object.getPrototypeOf(value) === null ? "null-prototype" : "plain"} metadata`, () => {
      const input = { operations: [{ action: "update", id: "1", set: { metadata: { value } } }] };
      assert.deepEqual(parseWrite(input), structuredClone(input));
    });
  }
  it("reads input getters once and rejects non-enumerable toJSON hooks", () => {
    let reads = 0;
    const metadata = {};
    Object.defineProperty(metadata, "value", {
      enumerable: true,
      get: () => (++reads === 1 ? "stable" : -0),
    });
    const parsed = parseWrite({ operations: [{ action: "update", id: "1", set: { metadata } }] });
    assert.equal(reads, 1);
    assert.deepEqual(parsed, {
      operations: [{ action: "update", id: "1", set: { metadata: { value: "stable" } } }],
    });
    const withToJson = {};
    Object.defineProperty(withToJson, "toJSON", { value: () => ({ value: "coerced" }) });
    assert.throws(
      () =>
        parseWrite({ operations: [{ action: "update", id: "1", set: { metadata: withToJson } }] }),
      { constructor: TaskError, code: "INVALID_ARGUMENTS" },
    );
  });

  // TypeBox reports update union errors at the operation path without naming the field.
  for (const { action, field, limit } of [
    { action: "create", field: "subject", limit: 240 },
    { action: "update", field: "subject", limit: 240 },
    { action: "create", field: "description", limit: 8000 },
    { action: "create", field: "skipReason", limit: 500 },
    { action: "update", field: "skipReason", limit: 500 },
  ] as const) {
    it(`enforces ${action} ${field} code-point boundaries at operation 1`, () => {
      const text = "😀".repeat(limit);
      // Each emoji takes two UTF-16 code units.
      assert.equal(text.length, limit * 2);
      const request = (value: string) => ({
        operations: [
          { action: "delete", id: "2" },
          action === "create"
            ? { action, task: { subject: "Task", description: "Details", [field]: value } }
            : { action, id: "1", set: { [field]: value } },
        ],
      });
      assert.deepEqual(parseWrite(request(text)), request(text));
      assert.throws(() => parseWrite(request(`${text}😀`)), {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field: action === "update" ? /operations\/1/ : new RegExp(`/1/(?:.*/)?${field}$`),
      });
    });
  }
});

for (const action of ["create", "update"] as const) {
  it(`accepts astral subject and description limits on ${JSON.stringify(action)}`, () => {
    const patch = { subject: "😀".repeat(240), description: "😀".repeat(8000) };
    assert.equal(patch.subject.length, 480);
    const input = {
      operations: [
        { action: "delete", id: "2" },
        action === "create" ? { action, task: patch } : { action, id: "1", set: patch },
      ],
    };
    assert.deepEqual(parseWrite(input), input);
  });
}

for (const { action, field, limit } of [
  { action: "create", field: "subject", limit: 240 },
  { action: "update", field: "subject", limit: 240 },
  { action: "create", field: "description", limit: 8000 },
  { action: "create", field: "skipReason", limit: 500 },
  { action: "update", field: "skipReason", limit: 500 },
] as const) {
  it(`checks ${action} ${field} code points independently of graphemes`, () => {
    // The combining sequence forms one grapheme. We still need a code point check after TypeBox validation.
    const patch = {
      subject: "Task",
      description: "Details",
      [field]: `x${"\u0301".repeat(limit)}`,
    };
    assert.throws(
      () =>
        parseWrite({
          operations: [
            { action: "delete", id: "2" },
            action === "create" ? { action, task: patch } : { action, id: "1", set: patch },
          ],
        }),
      {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field: `operations/1/${field}`,
      },
    );
  });
}

for (const action of ["create", "update"] as const) {
  it(`rejects a blank skip reason on ${action}`, () => {
    for (const skipReason of ["", " \t\n"]) {
      const patch = { status: "skipped", skipReason };
      const operation =
        action === "create"
          ? { action, task: { ...create.operations[0].task, ...patch } }
          : { action, id: "1", set: patch };
      assert.throws(() => parseWrite({ operations: [operation] }), {
        constructor: TaskError,
        code: "INVALID_ARGUMENTS",
        field: /\/0\/.+skipReason\b/,
      });
    }
  });
}

describe("result rendering branches", () => {
  for (const name of ["TaskRead", "TaskWrite"]) {
    it(`replays previous success and nested error details for ${JSON.stringify(name)}`, () => {
      const render = setup().tool(name).renderResult;
      if (!render) throw new Error("Missing renderer");
      const page = { ok: true, view: "summary", scope: "active", tasks: [], total: 0, omitted: 0 };
      const saved = {
        ok: true,
        changed: true,
        outcomes: [{ action: "delete", id: "1", changed: true }],
        active: page,
      };
      const failure = {
        ok: false,
        error: { code: "not_found", field: "id", message: "Missing" },
        active: page,
      };
      for (const details of [name === "TaskRead" ? page : saved, failure]) {
        const text = JSON.stringify(details);
        const heading = name === "TaskRead" ? "0 tasks returned" : "Saved: 1 operations";
        for (const expanded of [true, false]) {
          // The renderer only consumes the error flag from Pi's rendering context.
          const context = { isError: false } as Parameters<typeof render>[3];
          const lines: string[] = render(
            { details, content: [{ type: "text", text }] },
            { expanded, isPartial: false },
            makeTheme() as Theme,
            context,
          )
            .render(1000)
            .map((line) => line.trimEnd());
          assert.deepEqual(lines, details.ok ? (expanded ? [heading, text] : [heading]) : [text]);
        }
      }
    });
  }
  it("renders saved, unchanged and read summaries with optional text", async () => {
    const { execute, tool } = setup();
    const saved = await execute("TaskWrite", create);
    const unchanged = await execute("TaskWrite", {
      operations: [{ action: "update", id: "1", set: {} }],
    });
    const read = await execute("TaskRead");
    const afterLast = await execute("TaskRead", { afterId: "1" });
    for (const [name, result, heading] of [
      ["TaskWrite", saved, "Saved: 1 operations"],
      ["TaskWrite", unchanged, "Unchanged: 1 operations"],
      ["TaskRead", read, "1 tasks returned"],
      ["TaskRead", afterLast, "0 tasks returned"],
    ] as const) {
      const render = tool(name).renderResult;
      if (!render) throw new Error("missing renderer");
      const context = { isError: false } as Parameters<typeof render>[3];
      for (const expanded of [false, true]) {
        const rendered = render(
          {
            ...result,
            content: [
              { type: "text", text: "visible" },
              { type: "image", data: "ignored", mimeType: "image/png" },
            ],
          },
          { expanded, isPartial: false },
          makeTheme() as Theme,
          context,
        )
          .render(1000)
          .map((line) => line.trimEnd())
          .join("\n");
        assert.equal(rendered, heading + (expanded ? "\nvisible" : ""));
      }
    }
  });

  it("renders sanitized error text for each independent error signal", async () => {
    const { execute, tool } = setup();
    const success = await execute("TaskRead");
    const failure = await execute("TaskRead", { view: "details", ids: ["99"] });
    for (const name of ["TaskRead", "TaskWrite"]) {
      const render = tool(name).renderResult;
      if (!render) throw new Error("missing renderer");
      for (const [details, isError] of [
        [success.details, true],
        [failure.details, false],
        [undefined, false],
      ] as const) {
        for (const expanded of [false, true]) {
          const context = { isError } as Parameters<typeof render>[3];
          const rendered = render(
            {
              details,
              content: [
                { type: "text", text: "bad\u001b[31m\u0007 result" },
                { type: "image", data: "ignored", mimeType: "image/png" },
              ],
            },
            { expanded, isPartial: false },
            makeTheme() as Theme,
            context,
          )
            .render(1000)
            .map((line) => line.trimEnd())
            .join("\n");
          assert.equal(rendered, "bad result");
        }
      }
    }
  });
});

for (const [pending, skipped] of [
  [true, true],
  [false, false],
]) {
  it(`groups the no-argument task list with pending=${pending} and skipped=${skipped}`, async () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState([
        makeTask("1", { status: "completed" }),
        ...(pending ? [makeTask("2")] : []),
        makeTask("3", { status: "in_progress" }),
        ...(skipped ? [makeTask("4", { status: "skipped", skipReason: "Covered elsewhere" })] : []),
      ]),
    );
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    await command.handler("", ctx as unknown as Parameters<typeof command.handler>[1]);
    assert.deepEqual(
      ctx.ui.notify.mock.calls.map((call) => call.arguments),
      [
        [
          [
            pending
              ? "1/4 completed · 1 in progress · 1 pending · 1 skipped"
              : "1/2 completed · 1 in progress",
            "── in_progress ──",
            "  ◐ #3 Task 3",
            ...(pending ? ["── pending ──", "  ○ #2 Task 2"] : []),
            "── completed ──",
            "  ✓ #1 Task 1",
            ...(skipped ? ["── skipped ──", "  » #4 Task 4"] : []),
          ].join("\n"),
          "info",
        ],
      ],
    );
  });
}

it("omits JSON Schema uniqueItems while still rejecting duplicate items at runtime", () => {
  const { captured } = setup();
  for (const definition of captured.tools.values()) {
    assert.ok(!JSON.stringify(definition.parameters).includes('"uniqueItems"'));
    assert.ok(!JSON.stringify(definition.outputSchema).includes('"uniqueItems"'));
  }
  assert.throws(
    () =>
      decodeSnapshot({
        version: TASKS_SNAPSHOT_VERSION,
        tasks: [makeTask("1"), makeTask("2", { dependsOn: ["1", "1"] })],
        highWaterMark: 2,
      }),
    TaskError,
  );
});
