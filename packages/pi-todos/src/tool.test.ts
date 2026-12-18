import { describeToolOutput, renderToolOutputType } from "@earendil-works/pi-codemode/declarations";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import {
  createMockCtx,
  createMockPi,
  makeState,
  makeTask,
  makeTheme,
} from "../test/helpers/index.js";
import { formatTaskDetails } from "./format.js";
import { isRecord } from "./model.js";
import { decodeSnapshot, TASKS_SNAPSHOT_VERSION } from "./persistence.js";
import { LIMITS, parseRead, parseWrite, TaskError } from "./schema.js";
import * as store from "./store.js";
import { failSession, getTaskState, setForeground, setTaskState } from "./store.js";
import { registerTasksCommand, registerTaskTools } from "./tool.js";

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
    expect(Value.Check(definition.outputSchema, result.structuredContent)).toBe(true);
    expect(result.details).toEqual(result.structuredContent);
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent) },
    ]);
    expect(result.structuredContent).not.toHaveProperty("ok");
    expect(result.structuredContent).not.toHaveProperty("active.ok");
    return result;
  }
  return { pi, captured, tool, execute };
}
describe("task tool boundaries", () => {
  it.each(["TaskRead", "TaskWrite"])(
    "declares flat errors in the summary and rendered type for %s",
    (name) => {
      const schema = setup().tool(name).outputSchema;
      if (!isRecord(schema)) throw new Error("Missing output schema");
      const summary = describeToolOutput(name, schema);
      const type = renderToolOutputType(schema);
      for (const output of [summary, type]) {
        expect(output).toContain("error");
        expect(output).toContain("operationIndex?");
        expect(output).toContain("active?");
        expect(output).toContain(name === "TaskRead" ? "nextAfterId?" : "nextReady?");
        expect(output).not.toMatch(/\bok\b|\bcode\b/);
      }
      expect(type).toContain('"storage_error"');
      for (const error of ["unknown", { code: "not_found" }]) {
        expect(Value.Check(schema, { error, field: "id", message: "Missing" })).toBe(false);
      }
    },
  );
  it("registers only the two sequential tools and persists once before publication", async () => {
    const { pi, captured, execute } = setup();
    expect([...captured.tools.keys()].sort()).toEqual(["TaskRead", "TaskWrite"]);
    for (const tool of captured.tools.values()) expect(tool.executionMode).toBe("sequential");
    vi.mocked(pi.appendEntry).mockImplementation((_type, data) => {
      expect(getTaskState("test-session").tasks).toEqual([]);
      expect(decodeSnapshot(data).tasks).toHaveLength(2);
    });
    await execute("TaskWrite", { operations: [...create.operations, ...create.operations] });
    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
    expect(getTaskState("test-session").tasks.map((task) => task.id)).toEqual(["1", "2"]);
  });
  it("returns bounded recovery data and changes nothing on a failed batch", async () => {
    const { execute, pi } = setup();
    const result = await execute("TaskWrite", {
      operations: [...create.operations, { action: "update", id: "99", set: {} }],
    });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      error: "not_found",
      field: "id",
      operationIndex: 1,
      id: "99",
      active: { tasks: [], total: 0 },
    });
    expect(pi.appendEntry).not.toHaveBeenCalled();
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
    expect(noop.details).toMatchObject({
      changed: false,
      outcomes: [{ action: "update", id: "1", changed: false }],
    });
    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
  });
  it("leaves live state unchanged when persistence fails and reports an uncertain durable outcome", async () => {
    const { execute, pi } = setup();
    const state = makeState([makeTask()]);
    setTaskState("test-session", state);
    vi.mocked(pi.appendEntry).mockImplementation(() => {
      throw new Error("disk full");
    });
    const result = await execute("TaskWrite", create);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      error: "storage_error",
      field: "snapshot",
      message: expect.stringContaining(
        "In-memory task state unchanged. Disk state uncertain. Reload the session and verify before retrying creates.",
      ),
      active: { total: 1 },
    });
    expect(getTaskState("test-session")).toBe(state);
  });
  it("blocks reads and writes after restoration fails, without reporting an empty plan", async () => {
    const { execute, pi } = setup();
    failSession("test-session", new Error("old snapshot"));
    for (const [name, input] of [
      ["TaskWrite", create],
      ["TaskRead", {}],
    ] as const) {
      const result = await execute(name, input);
      expect(result.details).toMatchObject({ error: "unavailable" });
      expect(result.details).not.toHaveProperty("active");
    }
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });
  it("isolates simultaneous child writes and preserves every allocation", async () => {
    const { execute } = setup();
    await Promise.all([
      execute("TaskWrite", create, "parent"),
      execute("TaskWrite", create, "child"),
      execute("TaskWrite", create, "parent"),
    ]);
    expect(getTaskState("parent").tasks.map((task) => task.id)).toEqual(["1", "2"]);
    expect(getTaskState("child").tasks.map((task) => task.id)).toEqual(["1"]);
  });
  it("counts the details envelope and nextIds at the exact serialized boundary", async () => {
    const { execute } = setup();
    const ids = ["1", "2", "3"];
    const query = { view: "details", ids };
    const tasks = ids.map((id) => makeTask(id, { metadata: { data: "x".repeat(11_000) } }));
    setTaskState("test-session", makeState(tasks));
    const initial = await execute("TaskRead", query);
    expect(initial.details).toMatchObject({ nextIds: ["3"] });
    const padding = LIMITS.outputChars - JSON.stringify(initial.details).length;
    for (const extra of [0, 1]) {
      const second = makeTask("2", { metadata: { data: "x".repeat(11_000 + padding + extra) } });
      setTaskState("test-session", makeState([tasks[0], second, tasks[2]]));
      const page = await execute("TaskRead", query);
      expect(page.details).toMatchObject({ nextIds: extra ? ["2", "3"] : ["3"] });
      if (!extra) expect(JSON.stringify(page.details)).toHaveLength(LIMITS.outputChars);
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
    expect(JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(LIMITS.outputChars);
  });
  it("saves the allocated ID when a batch creates and deletes the same task", async () => {
    const { execute, pi } = setup();
    const result = await execute("TaskWrite", {
      operations: [
        { ...create.operations[0], ref: "temporary" },
        { action: "delete", id: "temporary" },
      ],
    });
    expect(result.details).toMatchObject({ changed: true, active: { tasks: [] } });
    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
    const [[, snapshot]] = vi.mocked(pi.appendEntry).mock.calls;
    expect(decodeSnapshot(snapshot)).toEqual(makeState([], 1));
    const next = await execute("TaskWrite", create);
    expect(next.details).toMatchObject({ outcomes: [{ id: "2" }] });
  });
});
describe("write operation validation paths", () => {
  it.each([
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
  ])("reports the real field for $name at operation 1", ({ operation, field }) => {
    expect(() => parseWrite({ operations: [...create.operations, operation] })).toThrow(
      expect.objectContaining({
        constructor: TaskError,
        code: "invalid_input",
        field: `write/operations/1/${field}`,
        message: expect.not.stringMatching(/required properties.*task/),
      }),
    );
  });

  it.each([
    { action: "remove" },
    {},
    { action: 5 },
    { action: "constructor" },
    { action: "__proto__" },
  ])("reports an invalid action at operation 1: %j", (operation) => {
    expect(() => parseWrite({ operations: [...create.operations, operation] })).toThrow(
      expect.objectContaining({
        constructor: TaskError,
        code: "invalid_input",
        field: "write/operations/1/action",
        message:
          "write/operations/1/action: must be one of create, update, delete. Task state unchanged.",
      }),
    );
  });

  it("preserves valid operations from every branch", () => {
    const input = {
      operations: [
        ...create.operations,
        { action: "update", id: "1", set: { status: "completed" } },
        { action: "delete", id: "2" },
      ],
    };
    expect(parseWrite(input)).toEqual(input);
  });

  it("reports the first invalid operation before later failures", () => {
    expect(() =>
      parseWrite({
        operations: [
          { action: "update", id: "1", set: { status: "deleted" } },
          { action: "remove" },
        ],
      }),
    ).toThrow(
      expect.objectContaining({
        constructor: TaskError,
        code: "invalid_input",
        field: "write/operations/0/set/status",
        message: expect.not.stringMatching(/required properties.*task/),
      }),
    );
  });

  it.each([null, "update"])("rejects a non-object operation without crashing: %j", (operation) => {
    expect(() => parseWrite({ operations: [...create.operations, operation] })).toThrow(
      expect.objectContaining({ constructor: TaskError, code: "invalid_input" }),
    );
  });

  it.each([
    { input: { ...create, extra: true }, field: "write/extra" },
    { input: { operations: [] }, field: "write/operations" },
    {
      input: { operations: Array.from({ length: 51 }, () => create.operations[0]) },
      field: "write/operations",
    },
  ])("reports the envelope field $field for %j", ({ input, field }) => {
    expect(() => parseWrite(input)).toThrow(
      expect.objectContaining({ constructor: TaskError, code: "invalid_input", field }),
    );
  });
});

describe("strict arguments without coercion", () => {
  it.each([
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
  ])("reports an unknown field at $field in plain language", ({ parse, input, field }) => {
    const run = () => parse(input);
    expect(run).toThrow(
      expect.objectContaining({
        constructor: TaskError,
        code: "invalid_input",
        field,
        message: expect.stringContaining(`${field}: is not an allowed field`),
      }),
    );
    expect(run).not.toThrow(/schema is false/);
  });
  it.each([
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
  ])("rejects invalid write %j", (value) => expect(() => parseWrite(value)).toThrow());
  it.each([
    { view: "details" },
    { ids: ["1"] },
    { view: "details", ids: ["1"], scope: "all" },
    { view: "details", ids: ["1"], afterId: "1" },
    { view: "details", ids: ["1", "1"] },
    { view: "summary", afterId: 2 },
    { taskId: "1" },
  ])("rejects invalid read %j", (value) => expect(() => parseRead(value)).toThrow());
  it.each([
    { name: "sparse array", values: new Array<string>(2) },
    { name: "array with extra keys", values: Object.assign(["saved"], { extra: "lost" }) },
    {
      name: "array hole balanced by an extra key",
      values: Object.assign(new Array<string>(1), { extra: "lost" }),
    },
  ])(
    "rejects a $name in nested metadata without saving or publishing a batch",
    async ({ values }) => {
      const { execute, pi } = setup();
      await execute("TaskWrite", create);
      const before = getTaskState("test-session");
      await expect(
        execute("TaskWrite", {
          operations: [
            ...create.operations,
            { action: "update", id: "1", set: { metadata: { nested: { values } } } },
          ],
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect(getTaskState("test-session")).toBe(before);
      expect(pi.appendEntry).toHaveBeenCalledTimes(1);
    },
  );
  it("preserves dense metadata arrays including empty arrays and explicit nulls across JSON snapshots", async () => {
    const { execute, pi } = setup();
    const metadata = { values: [[], [null, null], ["saved", true, 3, { nested: [] }]] };
    await execute("TaskWrite", {
      operations: [
        { action: "create", task: { subject: "Arrays", description: "Keep metadata", metadata } },
      ],
    });
    const snapshot = vi.mocked(pi.appendEntry).mock.calls[0][1];
    expect(decodeSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(
      getTaskState("test-session"),
    );
    expect(getTaskState("test-session").tasks[0].metadata).toEqual(metadata);
  });
  it("rejects cyclic metadata without recursion failure", () => {
    const value: { nested?: unknown } = {};
    value.nested = value;
    expect(() =>
      parseWrite({ operations: [{ action: "update", id: "1", set: { metadata: value } }] }),
    ).toThrow(/JSON/);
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
  expect(text).not.toContain("\u001b");
});
it.each(["", " \t\n "])(
  "makes completed tasks discoverable through the human command with %j",
  async (args) => {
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
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("#1"), "info");
  },
);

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
    expect(command.getArgumentCompletions("")).toEqual([
      { value: "1", label: "#1 Task 1", description: "pending" },
      { value: "2", label: "#2 Task 2", description: "in_progress" },
      { value: "3", label: "#3 Task 3", description: "completed" },
    ]);
  });

  it.each([
    { prefix: "1", ids: ["1", "10", "11"] },
    { prefix: "#2", ids: ["2"] },
    { prefix: " \t#2\n ", ids: ["2"] },
  ])("filters task IDs for prefix $prefix", ({ prefix, ids }) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState([makeTask("1"), makeTask("2"), makeTask("10"), makeTask("11")]),
    );
    setForeground("test-session");
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    expect(command.getArgumentCompletions(prefix)).toEqual(
      ids.map((id) => ({ value: id, label: `#${id} Task ${id}`, description: "pending" })),
    );
  });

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
    expect(command.getArgumentCompletions("")).toEqual([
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
    expect(command.getArgumentCompletions("")).toEqual(
      Array.from({ length: LIMITS.summaryItems }, (_, index) => ({
        value: String(index + 1),
        label: `#${index + 1} Task ${index + 1}`,
        description: "pending",
      })),
    );
  });

  it.each([
    { name: "no matching task", tasks: [makeTask()], prefix: "99" },
    { name: "an empty plan", tasks: [], prefix: "" },
  ])("returns null for $name", ({ tasks, prefix }) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState("test-session", makeState(tasks));
    setForeground("test-session");
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    expect(command.getArgumentCompletions(prefix)).toBeNull();
  });

  it("returns null when foreground restoration failed", () => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setForeground("test-session");
    failSession("test-session", new Error("old snapshot"));
    const command = captured.commands.get("tasks");
    if (!command?.getArgumentCompletions) throw new Error("missing command completions");
    expect(command.getArgumentCompletions("")).toBeNull();
  });
});

it("rejects long combining sequences before they can make summary pagination stall", () => {
  expect(() =>
    parseWrite({
      operations: [
        {
          action: "create",
          task: { subject: `x${"\u0301".repeat(LIMITS.subjectChars)}`, description: "Details" },
        },
      ],
    }),
  ).toThrow();
});

it("rejects explicit undefined fields instead of erasing stored requirements", () => {
  expect(() =>
    parseWrite({ operations: [{ action: "update", id: "1", set: { description: undefined } }] }),
  ).toThrow();
});

describe("ref argument validation", () => {
  it.each(["", "1abc", "_abc", "-abc", "a b", "a.b", "é", "A".repeat(LIMITS.refChars + 1)])(
    "rejects invalid ref %j in declarations, dependencies, and targets",
    (ref) => {
      for (const operation of [
        { action: "create", ref, task: { subject: "A", description: "Details" } },
        { action: "create", task: { subject: "B", description: "Details", dependsOn: [ref] } },
        { action: "update", id: "1", set: { dependsOn: [ref] } },
        { action: "update", id: ref, set: {} },
        { action: "delete", id: ref },
      ]) {
        expect(() => parseWrite({ operations: [operation] })).toThrow(
          expect.objectContaining({ code: "invalid_input" }),
        );
      }
    },
  );

  it.each(["A".repeat(LIMITS.refChars), "Build_A-1"])(
    "accepts ref %s as an update and delete target",
    (ref) => {
      const operations = [
        { action: "create", ref, task: { subject: "A", description: "Details" } },
        { action: "update", id: "1", set: { dependsOn: [ref] } },
        { action: "update", id: ref, set: {} },
        { action: "delete", id: ref },
      ];
      expect(parseWrite({ operations }).operations).toEqual(operations);
    },
  );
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
  expect(result.isError).not.toBe(true);
  expect(pi.appendEntry).toHaveBeenCalledTimes(1);
  const snapshot = JSON.parse(JSON.stringify(vi.mocked(pi.appendEntry).mock.calls[0][1]));
  const restored = decodeSnapshot(snapshot);
  expect(restored).toEqual(getTaskState("test-session"));
  expect(restored.tasks.map(({ dependsOn }) => dependsOn)).toEqual([[], ["1"]]);
  for (const task of snapshot.tasks) expect(task).not.toHaveProperty("ref");
});

describe("human command failures", () => {
  it.each(["", "1", "#1", "invalid"])(
    "reports a failed session once before handling %j",
    async (args) => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      failSession("test-session", new Error("x"));
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: true });
      await expect(
        command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]),
      ).resolves.toBeUndefined();
      expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("restoration failed"),
        "error",
      );
    },
  );

  it.each(["", " \t\n "])("handles an empty session with blank argument %j", async (args) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
    expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("No tasks yet.", "info");
  });

  it.each(["task", "unexpected"])("handles a %s error from state access", async (kind) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    const error =
      kind === "task"
        ? new TaskError("unavailable", "session", "bad\u001b[31mstate")
        : new Error("unexpected");
    const spy = vi.spyOn(store, "getTaskState").mockImplementationOnce(() => {
      throw error;
    });
    try {
      const result = command.handler("", ctx as unknown as Parameters<typeof command.handler>[1]);
      if (kind === "task") {
        await expect(result).resolves.toBeUndefined();
        expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
          "session: badstate. Task state unchanged.",
          "error",
        );
      } else {
        await expect(result).rejects.toBe(error);
        expect(ctx.ui.notify).not.toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("human command arguments", () => {
  it.each(["3", "#3", " \t3\n ", " \t#3\n "])(
    "shows the selected task and only open blockers for %j",
    async (args) => {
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
      expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(formatTaskDetails(task, ["2"]), "info");
    },
  );

  it.each([false, true])("reports unknown IDs with an empty plan=%s", async (empty) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState("test-session", makeState(empty ? [] : [makeTask()]));
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    for (const args of ["99", " \t#99\n "]) {
      vi.mocked(ctx.ui.notify).mockClear();
      await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
      expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("Task #99 does not exist.", "error");
    }
  });

  it.each([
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
  ])("rejects invalid argument %j before the empty-plan path", async (args) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
    expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
      "Usage: /tasks [id] — list all tasks, or show one task's details.",
      "error",
    );
  });

  it.each(["", " \t ", "1", "#1", "invalid"])(
    "requires UI before accessing failed state or handling %j",
    async (args) => {
      const { pi, captured } = createMockPi();
      registerTasksCommand(pi);
      failSession("test-session", new Error("x"));
      const command = captured.commands.get("tasks");
      if (!command) throw new Error("missing command");
      const ctx = createMockCtx({ hasUI: false });
      await command.handler(args, ctx as unknown as Parameters<typeof command.handler>[1]);
      expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
        "/tasks requires interactive mode",
        "error",
      );
    },
  );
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
    expect(parseWrite(request(metadata))).toEqual(request(metadata));
    expect(() => parseWrite(request({ nested: metadata }))).toThrow(
      expect.objectContaining({ code: "invalid_input", constructor: TaskError }),
    );
  });

  it.each([new (class Metadata {})(), new Date(0), new Map(), Object.create({ inherited: true })])(
    "rejects non-JSON metadata prototypes: %j",
    (value) => {
      expect(() =>
        parseWrite({ operations: [{ action: "update", id: "1", set: { metadata: { value } } }] }),
      ).toThrow(
        expect.objectContaining({
          constructor: TaskError,
          message: expect.stringContaining("JSON objects and arrays"),
        }),
      );
    },
  );

  it.each([{}, Object.create(null)])("accepts plain and null-prototype metadata: %j", (value) => {
    const input = { operations: [{ action: "update", id: "1", set: { metadata: { value } } }] };
    expect(parseWrite(input)).toEqual(input);
  });
  it("reads input getters once and rejects non-enumerable toJSON hooks", () => {
    let reads = 0;
    const metadata = {};
    Object.defineProperty(metadata, "value", {
      enumerable: true,
      get: () => (++reads === 1 ? "stable" : -0),
    });
    const parsed = parseWrite({ operations: [{ action: "update", id: "1", set: { metadata } }] });
    expect(reads).toBe(1);
    expect(parsed).toEqual({
      operations: [{ action: "update", id: "1", set: { metadata: { value: "stable" } } }],
    });
    const withToJson = {};
    Object.defineProperty(withToJson, "toJSON", { value: () => ({ value: "coerced" }) });
    expect(() =>
      parseWrite({ operations: [{ action: "update", id: "1", set: { metadata: withToJson } }] }),
    ).toThrow(expect.objectContaining({ constructor: TaskError, code: "invalid_input" }));
  });

  // TypeBox reports update union errors at the operation path without naming the field.
  it.each([
    { action: "create", field: "subject", limit: 240 },
    { action: "update", field: "subject", limit: 240 },
    { action: "create", field: "description", limit: 8000 },
  ] as const)(
    "enforces $action $field code-point boundaries at operation 1",
    ({ action, field, limit }) => {
      const text = "😀".repeat(limit);
      // Each emoji takes two UTF-16 code units, so 240 code points have a JS length of 480.
      expect(text.length).toBe(limit * 2);
      const request = (value: string) => ({
        operations: [
          { action: "delete", id: "2" },
          action === "create"
            ? { action, task: { subject: "Task", description: "Details", [field]: value } }
            : { action, id: "1", set: { [field]: value } },
        ],
      });
      expect(parseWrite(request(text))).toEqual(request(text));
      expect(() => parseWrite(request(`${text}😀`))).toThrow(
        expect.objectContaining({
          constructor: TaskError,
          code: "invalid_input",
          field:
            action === "update"
              ? expect.stringContaining("operations/1")
              : expect.stringMatching(new RegExp(`/1/(?:.*/)?${field}$`)),
        }),
      );
    },
  );
});

it.each(["create", "update"] as const)(
  "accepts astral subject and description limits on %s",
  (action) => {
    const patch = { subject: "😀".repeat(240), description: "😀".repeat(8000) };
    expect(patch.subject.length).toBe(480);
    const input = {
      operations: [
        { action: "delete", id: "2" },
        action === "create" ? { action, task: patch } : { action, id: "1", set: patch },
      ],
    };
    expect(parseWrite(input)).toEqual(input);
  },
);

it.each([
  { action: "create", field: "subject", limit: 240 },
  { action: "update", field: "subject", limit: 240 },
  { action: "create", field: "description", limit: 8000 },
] as const)(
  "checks $action $field code points independently of graphemes",
  ({ action, field, limit }) => {
    // The combining sequence forms one grapheme. We still need a code point check after TypeBox validation.
    const patch = {
      subject: "Task",
      description: "Details",
      [field]: `x${"\u0301".repeat(limit)}`,
    };
    expect(() =>
      parseWrite({
        operations: [
          { action: "delete", id: "2" },
          action === "create" ? { action, task: patch } : { action, id: "1", set: patch },
        ],
      }),
    ).toThrow(
      expect.objectContaining({
        constructor: TaskError,
        code: "invalid_input",
        field: `operations/1/${field}`,
      }),
    );
  },
);

describe("result rendering branches", () => {
  it.each(["TaskRead", "TaskWrite"])(
    "replays previous success and nested error details for %s",
    (name) => {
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
          const lines = render(
            { details, content: [{ type: "text", text }] },
            { expanded, isPartial: false },
            makeTheme() as Theme,
            context,
          )
            .render(1000)
            .map((line) => line.trimEnd());
          expect(lines).toEqual(details.ok ? (expanded ? [heading, text] : [heading]) : [text]);
        }
      }
    },
  );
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
        expect(rendered).toBe(heading + (expanded ? "\nvisible" : ""));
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
          expect(rendered).toBe("bad result");
        }
      }
    }
  });
});

it.each([true, false])(
  "groups the no-argument task list with pending present=%s",
  async (pending) => {
    const { pi, captured } = createMockPi();
    registerTasksCommand(pi);
    setTaskState(
      "test-session",
      makeState([
        makeTask("1", { status: "completed" }),
        ...(pending ? [makeTask("2")] : []),
        makeTask("3", { status: "in_progress" }),
      ]),
    );
    const command = captured.commands.get("tasks");
    if (!command) throw new Error("missing command");
    const ctx = createMockCtx({ hasUI: true });
    await command.handler("", ctx as unknown as Parameters<typeof command.handler>[1]);
    expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
      [
        pending ? "1/3 completed · 1 in progress · 1 pending" : "1/2 completed · 1 in progress",
        "── in_progress ──",
        "  ◐ #3 Task 3",
        ...(pending ? ["── pending ──", "  ○ #2 Task 2"] : []),
        "── completed ──",
        "  ✓ #1 Task 1",
      ].join("\n"),
      "info",
    );
  },
);

it("omits JSON Schema uniqueItems while still rejecting duplicate items at runtime", () => {
  const { captured } = setup();
  for (const definition of captured.tools.values()) {
    expect(JSON.stringify(definition.parameters)).not.toContain('"uniqueItems"');
    expect(JSON.stringify(definition.outputSchema)).not.toContain('"uniqueItems"');
  }
  expect(() =>
    decodeSnapshot({
      version: TASKS_SNAPSHOT_VERSION,
      tasks: [makeTask("1"), makeTask("2", { dependsOn: ["1", "1"] })],
      highWaterMark: 2,
    }),
  ).toThrow(TaskError);
});
