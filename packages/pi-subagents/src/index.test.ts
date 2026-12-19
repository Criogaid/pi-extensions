/// <reference lib="es2024.string" />

import { waitFor } from "./setup.testing.ts";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
  KeybindingHints,
  AgentBeforeSettleEvent,
  AgentSettledEvent,
  AgentStartEvent,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ExtensionUIContext,
  InputEvent,
  SessionEntry,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolCallEvent,
  ToolDefinition,
  ToolExecutionEndEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { initTheme, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { AgentDefinition } from "./pi/agents.ts";
import * as agentDefinitions from "./pi/agents.ts";
import { pluginConfigPath } from "./generated/config.ts";

import * as modelChoices from "./pi/models.ts";
import {
  CONTROL_TOOL,
  MODELS_SECTION,
  RESULT_MESSAGE_TYPE,
  SESSION_ENTRY_TYPE,
  SUBAGENT_TOOL,
  THINKING_LEVELS,
  UI_KEY,
} from "./pi/names.ts";
import type { RunRecord } from "./pi/run.ts";
import type { NewRun, SessionSpec } from "./pi/spec.ts";
import { assistant, model, modelRegistry, spec, stub, usage } from "./fixtures.testing.ts";
import { loaders, sdk, sessions, trustGet } from "./sdk-mock.testing.ts";

const discoverAgents = mock.fn(agentDefinitions.discoverAgents);
const readChoices = mock.fn(modelChoices.readModelChoices);
mock.module("./pi/agents.ts", { namedExports: { ...agentDefinitions, discoverAgents } });
mock.module("./pi/models.ts", { namedExports: { ...modelChoices, readModelChoices: readChoices } });
const { SubagentRegistry } = await import("./pi/runner.ts");
const { default: extension } = await import("./index.ts");
const hints: KeybindingHints = { keyHint: () => "", keyText: () => "" };
const oldDir = process.env.PI_CODING_AGENT_DIR;
let clock: import("node:test").Mock<typeof Date.now>;
let timerCount: () => number;
function fakeTimers() {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const scheduled = mock.method(globalThis, "setTimeout");
  const cleared = mock.method(globalThis, "clearTimeout");
  timerCount = () =>
    scheduled.mock.calls.filter(
      ({ result }) => !cleared.mock.calls.some((call) => call.arguments[0] === result),
    ).length;
}
async function waitForState(check: () => Promise<void>) {
  const deadline = performance.now() + 2000;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (!(error instanceof assert.AssertionError) || performance.now() >= deadline) throw error;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
async function advance(ms: number) {
  await new Promise<void>((resolve) => setImmediate(resolve));
  mock.timers.tick(ms);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// Nested report assertions distinguish exact lists from partial object fields.
const isString = (value: unknown) => assert.equal(typeof value, "string");
const isFunction = (value: unknown) => assert.equal(typeof value, "function");
const isArray = (value: unknown) => assert.ok(Array.isArray(value));
const present = (value: unknown) => assert.ok(value != null);
const containing = (part: string) => (value: unknown) =>
  assert.ok(
    typeof value === "string" && value.includes(part),
    `Expected ${value} to include ${part}`,
  );
const excluding = (part: string) => (value: unknown) =>
  assert.ok(typeof value === "string" && !value.includes(part));
const matching = (regex: RegExp) => (value: unknown) => {
  assert.equal(typeof value, "string");
  assert.match(String(value), regex);
};
const shape = (expected: unknown) => (actual: unknown) => assertShape(actual, expected);
function assertShape(actual: unknown, expected: unknown) {
  assertPattern(actual, expected, true);
}
function assertPattern(actual: unknown, expected: unknown, partial = false): void {
  if (typeof expected === "function") {
    expected(actual);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual));
    assert.equal(actual.length, expected.length);
    expected.forEach((item, index) => assertPattern(actual[index], item, partial));
    return;
  }
  if (
    expected &&
    typeof expected === "object" &&
    Object.getPrototypeOf(expected) === Object.prototype
  ) {
    assert.ok(actual && typeof actual === "object");
    if (!partial) assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
    for (const [key, item] of Object.entries(expected)) {
      assert.ok(key in actual, `Missing ${key}`);
      assertPattern(Reflect.get(actual, key), item, partial);
    }
    return;
  }
  assert.deepEqual(actual, expected);
}
function containsItems(items: unknown[]) {
  return (actual: unknown) => {
    assert.ok(Array.isArray(actual));
    for (const item of items) {
      assert.ok(actual.length);
      for (const [index, candidate] of actual.entries()) {
        try {
          assertPattern(candidate, item);
          break;
        } catch (error) {
          if (!(error instanceof assert.AssertionError) || index === actual.length - 1) throw error;
        }
      }
    }
  };
}

type Details = { runs: RunRecord[] };
type HarnessEvent =
  | SessionStartEvent
  | SessionShutdownEvent
  | SessionTreeEvent
  | BeforeAgentStartEvent
  | ToolCallEvent
  | ToolExecutionEndEvent
  | AgentStartEvent
  | TurnEndEvent
  | InputEvent
  | AgentBeforeSettleEvent
  | AgentSettledEvent;
type ToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];

function catalogTool(name: string, path: string): ToolInfo {
  return stub<ToolInfo>({ name, sourceInfo: stub<ToolInfo["sourceInfo"]>({ path }) });
}

function entry(id: string, customType: string, data?: unknown): SessionEntry {
  return {
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00Z",
    type: "custom",
    customType,
    ...(data !== undefined && { data }),
  };
}

function beforeSettle(
  outcome: AgentBeforeSettleEvent["outcome"] = "completed",
): AgentBeforeSettleEvent {
  return {
    type: "agent_before_settle",
    outcome,
    entries: [],
    continue: false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: true,
    },
  };
}

function turnEnd(overrides: Partial<TurnEndEvent> = {}): TurnEndEvent {
  return {
    ...beforeSettle(),
    type: "turn_end",
    turnIndex: 1,
    message: assistant(),
    messageEntryId: "assistant",
    toolResults: [],
    toolResultEntryIds: [],
    ...overrides,
  };
}

function harness(mode: ExtensionContext["mode"] = "tui") {
  const tools = new Map<string, ToolDefinition<TSchema, Details, unknown>>();
  const handlers = new Map<string, (event: HarnessEvent, ctx: ExtensionContext) => unknown>();
  const getAllTools = mock.fn<ExtensionAPI["getAllTools"]>(() => []);
  const getThinkingLevel = mock.fn<ExtensionAPI["getThinkingLevel"]>(() => "medium");
  let activeTools = ["read", "bash", SUBAGENT_TOOL, CONTROL_TOOL];
  const setActiveTools = mock.fn<ExtensionAPI["setActiveTools"]>((names) => {
    activeTools = [...names];
  });
  const chat: string[] = [];
  const notify = mock.fn<ExtensionUIContext["notify"]>((message) => {
    chat.push(message);
  });
  const setStatus = mock.fn<ExtensionUIContext["setStatus"]>();
  const theme = stub<ExtensionUIContext["theme"]>({
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
  });
  const widgets = new Map<string, Component>();
  const setWidget = mock.fn(
    (key: string, content: string[] | Parameters<ExtensionUIContext["setWidget"]>[1]) => {
      if (typeof content === "function")
        widgets.set(key, content(stub<TUI>({ requestRender: mock.fn(() => {}) }), theme));
      else widgets.delete(key);
    },
  );
  const registerMessageRenderer = mock.fn<ExtensionAPI["registerMessageRenderer"]>();
  const sendMessage = mock.fn<ExtensionAPI["sendMessage"]>();
  const appendEntry = mock.fn<ExtensionAPI["appendEntry"]>();
  const branch: SessionEntry[] = [];
  const parent = new AbortController();
  const hasPendingMessages = mock.fn(() => false);
  const ctx = stub<ExtensionToolContext>({
    signal: parent.signal,
    hasPendingMessages,
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: "/workspace",
    model: model(),
    modelRegistry: modelRegistry(),
    isProjectTrusted: () => true,
    tools: [],
    executeTool: mock.fn<ExtensionToolContext["executeTool"]>(async () => {
      throw new Error("Unexpected parent tool execution");
    }),
    ui: stub<ExtensionUIContext>({
      notify,
      setStatus,
      setWidget,
      theme,
    }),
    sessionManager: stub<ExtensionContext["sessionManager"]>({
      getSessionFile: () => undefined,
      getSessionDir: () => "/sessions",
      getSessionId: () => "parent-session",
      getBranch: () => branch,
    }),
  });
  const api = stub<ExtensionAPI>({
    on(event, handler) {
      if (
        ![
          "session_start",
          "session_shutdown",
          "session_tree",
          "tool_call",
          "tool_result",
          "tool_execution_end",
          "before_agent_start",
          "agent_start",
          "input",
          "turn_end",
          "agent_before_settle",
          "agent_settled",
        ].includes(event)
      ) {
        throw new Error(`Unexpected event: ${event}`);
      }
      // The map dispatches by event.type, preserving the SDK overload's event/handler correlation.
      handlers.set(event, handler as (event: HarnessEvent, ctx: ExtensionContext) => unknown);
      return () => {
        handlers.delete(event);
      };
    },
    registerTool: (tool) => {
      // Both registered tools return the same runs contract, checked below through their public results.
      tools.set(tool.name, tool as ToolDefinition<TSchema, Details, unknown>);
    },
    registerMessageRenderer,
    sendMessage,
    appendEntry,
    getActiveTools: () => [...activeTools],
    setActiveTools,
    getAllTools,
    getThinkingLevel,
  });
  extension(api);
  return {
    tools,
    ctx,
    parent,
    hasPendingMessages,
    handlers,
    getAllTools,
    getThinkingLevel,
    setActiveTools,
    notify,
    setStatus,
    setWidget,
    get widget() {
      return widgets.get(UI_KEY);
    },
    chat,
    renderUI(width: number) {
      return [...chat, ...[...widgets.values()].flatMap((widget) => widget.render(width))].join(
        "\n",
      );
    },
    registerMessageRenderer,
    sendMessage,
    appendEntry,
    branch,
    async emit(event: HarnessEvent) {
      const handler = handlers.get(event.type);
      if (!handler) throw new Error(`Missing handler: ${event.type}`);
      return handler(event, ctx);
    },
    async execute(
      name: string,
      params: unknown,
      signal?: AbortSignal,
      onUpdate?: (result: AgentToolResult<Details>) => void,
      context: ExtensionToolContext = ctx,
    ) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Missing tool: ${name}`);
      assert.notEqual(tool.outputSchema, undefined);
      const result = await tool.execute("call-id", params, signal, onUpdate, context);
      if (tool.outputSchema) assert.equal(Check(tool.outputSchema, result.structuredContent), true);
      return result;
    },
  };
}

describe("extension tools", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => {
    discoverAgents.mock.resetCalls();
    readChoices.mock.resetCalls();
    h = harness();
  });
  for (const [name, promptSnippet, openWorldHint] of [
    [
      SUBAGENT_TOOL,
      "Start or continue isolated subagent sessions that run in the background",
      true,
    ],
    [CONTROL_TOOL, "List, inspect, wait for, stop or steer subagent sessions", false],
  ] as const) {
    it(`registers ${name} prompt snippet and permission hints`, () => {
      const tool = h.tools.get(name);
      assert.equal(tool?.promptSnippet, promptSnippet);
      assert.deepEqual(tool?.annotations, {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint,
      });
    });
  }
  afterEach(async () => {
    try {
      await h.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      mock.reset();
    }
  });

  async function expectRejectedBatch(runs: NewRun[], message: string) {
    const before = await h.execute(CONTROL_TOOL, { action: "list" });
    const create = mock.method(SubagentRegistry.prototype, "create");
    const start = mock.method(SubagentRegistry.prototype, "start");
    const persisted = h.appendEntry.mock.calls.length;
    const opened = sdk.createAgentSession.mock.calls.length;
    const result = await h.execute(SUBAGENT_TOOL, { runs });
    assert.equal(result.isError, true);
    assertPattern(result.content, [{ type: "text", text: containing(message) }]);
    assert.deepEqual(result.details, { runs: [] });
    assertShape(result.structuredContent, {
      error: isString,
      message: containing(message),
    });
    assert.equal(create.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(sdk.createAgentSession.mock.callCount(), opened);
    assert.equal(h.appendEntry.mock.callCount(), persisted);
    assert.deepEqual(await h.execute(CONTROL_TOOL, { action: "list" }), before);
    return result;
  }

  function waitForRuns(launch: AgentToolResult<Details>) {
    return h.execute(CONTROL_TOOL, {
      action: "wait",
      sessions: launch.details.runs.map((run) => run.session),
    });
  }

  async function expectFinished(ids: string[]) {
    await waitForState(async () => {
      const result = await h.execute(CONTROL_TOOL, { action: "list", sessions: ids });
      const text = result.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      assert.equal(
        text.split("\n").filter((line) => line.includes("idle (last: done")).length,
        ids.length,
      );
    });
  }

  for (const row of [SUBAGENT_TOOL, CONTROL_TOOL]) {
    describe(`${JSON.stringify(row)} plain results`, () => {
      const name = row;
      for (const row of [
        {
          label: "text",
          content: [
            { type: "text", text: "First result" },
            { type: "text", text: "Later result" },
          ],
          expected: "First result",
        },
        { label: "empty text", content: [{ type: "text", text: "" }], expected: "(no output)" },
        {
          label: "non-text first part",
          content: [
            { type: "image", data: "AA==", mimeType: "image/png" },
            { type: "text", text: "Later result" },
          ],
          expected: "(no output)",
        },
        { label: "empty content", content: [], expected: "(no output)" },
      ] satisfies {
        label: string;
        content: AgentToolResult<Details>["content"];
        expected: string;
      }[]) {
        it(`renders ${row.label} with toolOutput color`, () => {
          const { content, expected } = row;
          const render = h.tools.get(name)?.renderResult;
          if (!render) throw new Error("Missing result renderer");
          const fg = mock.fn<ExtensionUIContext["theme"]["fg"]>((_color, text) => text);
          const theme = stub<ExtensionUIContext["theme"]>({ fg });
          const component = render(
            { content, details: { runs: [] } },
            stub<Parameters<typeof render>[1]>({ expanded: false }),
            theme,
            stub<Parameters<typeof render>[3]>({ ...hints }),
          );
          assert.deepEqual(
            component.render(160).map((line) => stripVTControlCharacters(line).trimEnd()),
            [expected],
          );
          assert.deepEqual(
            fg.mock.calls.map((call) => call.arguments),
            [["toolOutput", expected]],
          );
        });
      }
    });
  }

  for (const row of ["peek", "wait"] as const) {
    describe(`${JSON.stringify(row)} result card`, () => {
      const action = row;
      for (const row of [false, true]) {
        it(`shows unknown-session diagnostics alongside a run, expanded=${JSON.stringify(row)}`, async () => {
          const expanded = row;
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ name: "known worker", task: "Inspect the result card" }],
          });
          await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
          const pending = h.execute(CONTROL_TOOL, {
            action,
            sessions: [launched.details.runs[0].session, "mistyped-id"],
          });
          if (action === "wait") sessions[0].finish();
          const result = await pending;
          const diagnostic = /session mistyped-id: no such session|No such session: mistyped-id\./;
          assertPattern(result.content, [{ type: "text", text: matching(diagnostic) }]);

          const render = h.tools.get(CONTROL_TOOL)?.renderResult;
          if (!render) throw new Error("Missing control result renderer");
          const card = render(
            result,
            stub<Parameters<typeof render>[1]>({ expanded }),
            h.ctx.ui.theme,
            stub<Parameters<typeof render>[3]>({ ...hints }),
          );
          const text = stripVTControlCharacters(card.render(160).join("\n"));
          assert.ok(text.includes("known worker"));
          assert.match(text, diagnostic);
        });
      }
    });
  }

  it("registers the dispatch tools and lifecycle handlers", () => {
    assert.deepEqual([...h.tools.keys()], [SUBAGENT_TOOL, CONTROL_TOOL]);
    assert.deepEqual([...h.handlers.keys()].sort(), [
      "agent_before_settle",
      "agent_settled",
      "agent_start",
      "before_agent_start",
      "input",
      "session_shutdown",
      "session_start",
      "session_tree",
      "tool_result",
      "turn_end",
    ]);
    assertPattern(
      h.registerMessageRenderer.mock.calls.map((call) => call.arguments),
      [[RESULT_MESSAGE_TYPE, isFunction]],
    );
  });

  for (const row of [
    { label: "missing runs", input: {} },
    { label: "malformed run", input: { runs: [null, { task: "wildcard", tools: ["*"] }] } },
    {
      label: "removed background with scoped MCP tools",
      input: {
        background: true,
        runs: [{ task: "direct", tools: ["mcp__a__b"] }],
      },
    },
  ]) {
    it(`reports all MCP reach for ${row.label}`, () => {
      const { input } = row;
      assert.equal(h.tools.get(SUBAGENT_TOOL)?.reachesTools?.(input), "all");
    });
  }

  it("reports MCP reach using the cold scope and the live declarations", async () => {
    const saved = spec({ id: "saved-mcp", tools: ["read", "mcp__beta__*"] });
    h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
    await h.emit({ type: "session_start", reason: "startup" });
    const reach = h.tools.get(SUBAGENT_TOOL)?.reachesTools;
    assert.equal(typeof reach, "function");
    assert.deepEqual(
      reach?.({ runs: [{ task: "default" }, { task: "plain", tools: ["read", "grep"] }] }),
      [],
    );
    assert.deepEqual(reach?.({ runs: [{ task: "direct", tools: ["read", "mcp__alpha__ping"] }] }), [
      "mcp__alpha__ping",
    ]);
    assert.equal(
      reach?.({ runs: [{ task: "continue", session: saved.id, tools: ["read"] }] }),
      "all",
    );
    assert.deepEqual(
      reach?.({ runs: [{ task: "missing", session: "missing", tools: ["*"] }] }),
      [],
    );
    assert.deepEqual(
      reach?.({ runs: [{ task: "space prefix", session: ` ${saved.id}`, tools: ["*"] }] }),
      [],
    );
    assert.equal(sdk.SessionManager.open.mock.callCount(), 0);
    assert.deepEqual(reach?.({ runs: [{ task: "agent", agent: "scout" }] }), []);
    for (const run of [
      { task: "all", tools: ["*"] },
      { task: "mcp wildcard", tools: ["mcp__*"] },
      { task: "search wildcard", tools: ["*search*"] },
      { task: "resource", tools: ["read_mcp_resource"] },
    ]) {
      assert.equal(reach?.({ runs: [run] }), "all");
    }

    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ session: saved.id, task: "continue" }],
    });
    const waiting = waitForRuns(launched);
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.deepEqual(reach?.({ runs: [{ task: "continue", session: saved.id }] }), []);
    sessions[0].finish(assistant());
    await waiting;
  });

  describe("working directories", () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "pi-index-cwd-"));
      h.ctx.cwd = root;
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it("rejects an explicit missing cwd before creating or starting any run", async () => {
      await expectRejectedBatch(
        [{ task: "inspect", cwd: "missing" }],
        `Run 1: cwd ${join(root, "missing")} is not a directory.`,
      );
    });

    it("rejects an explicit file cwd before creating or starting any run", async () => {
      const cwd = join(root, "file");
      writeFileSync(cwd, "");
      await expectRejectedBatch(
        [{ task: "inspect", cwd }],
        `Run 1: cwd ${cwd} is not a directory.`,
      );
    });

    it("rejects a missing cwd in the second run without starting the first run", async () => {
      await expectRejectedBatch(
        [
          { task: "valid", cwd: root },
          { task: "invalid", cwd: "missing" },
        ],
        `Run 2: cwd ${join(root, "missing")} is not a directory.`,
      );
    });

    it("resolves an existing relative cwd against the parent cwd and completes the run", async () => {
      const cwd = join(root, "nested");
      mkdirSync(cwd);
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "inspect", cwd: "nested" }],
      });
      const waiting = waitForRuns(launched);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assertPattern(
        sdk.createAgentSession.mock.calls.map((call) => call.arguments),
        containsItems([[shape({ cwd })]]),
      );
      sessions[0].finish(assistant());
      assertShape((await waiting).details.runs, [{ status: "done" }]);
    });
  });

  for (const row of [
    { label: "empty", task: "" },
    { label: "whitespace-only", task: "   \n" },
  ]) {
    it(`rejects a ${row.label} task before creating or starting any run`, async () => {
      const { task } = row;
      await expectRejectedBatch([{ task }], "Run 1 has a blank task; say what it should do.");
    });
  }

  it("rejects a blank task in the second run without starting the first run", async () => {
    await expectRejectedBatch(
      [{ task: "valid" }, { task: "" }],
      "Run 2 has a blank task; say what it should do.",
    );
  });

  it("rejects a blank task when continuing a session without starting it", async () => {
    const saved = spec();
    h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
    await h.emit({ type: "session_start", reason: "startup" });
    await expectRejectedBatch(
      [{ session: saved.id, task: "" }],
      "Run 1 has a blank task; say what it should do.",
    );
  });

  for (const row of [
    { field: "agent", settings: { agent: "researcher" } },
    { field: "name", settings: { name: "" } },
    { field: "role", settings: { role: "" } },
    { field: "cwd", settings: { cwd: "" } },
    { field: "model", settings: { model: "" } },
    { field: "thinking", settings: { thinking: "off" as const } },
    { field: "tools", settings: { tools: [] } },
    {
      field: "name, role, cwd, model, thinking, tools",
      settings: {
        tools: [],
        thinking: "low" as const,
        model: "unique",
        cwd: ".",
        role: "review",
        name: "new",
      },
    },
  ]) {
    it(`rejects continuation settings (${row.field}) before creating or starting any run`, async () => {
      const { field, settings } = row;
      const saved = spec();
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      await expectRejectedBatch(
        [{ task: "valid new run" }, { session: saved.id, task: "continue", ...settings }],
        `Subagent session ${saved.id} keeps its own ${field}; continue it with only a task, or start a new session.`,
      );
      assert.equal(h.appendEntry.mock.callCount(), 0);
    });
  }

  it("rejects an unknown session in a later item without dispatching the batch", async () => {
    await expectRejectedBatch(
      [{ task: "valid" }, { session: "missing", task: "continue" }],
      'Unknown subagent session "missing".',
    );
  });

  for (const row of ["+read", "-read"]) {
    it(`rejects tools modifier ${JSON.stringify(row)} before starting a sibling`, async () => {
      const modifier = row;
      const result = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "valid" }, { task: "invalid tools", tools: [modifier] }],
      });
      assertShape(result, {
        isError: true,
        content: [{ type: "text", text: matching(/tools.*modifier.*names or "\*" patterns/) }],
        details: { runs: [] },
        structuredContent: {
          error: "INVALID_ARGUMENTS",
          message: matching(/tools.*modifier.*names or "\*" patterns/),
        },
      });
      assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    });
  }

  it("rejects a cold continuation with a missing child file before starting a sibling", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-index-child-"));
    try {
      const file = join(dir, "missing.jsonl");
      const saved = spec({ file });
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      const result = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "valid" }, { task: "continue", session: saved.id }],
      });
      assertShape(result, {
        isError: true,
        content: [
          {
            type: "text",
            text: containing(`its session file ${file} is missing or belongs to another session`),
          },
        ],
        details: { runs: [] },
        structuredContent: {
          error: "SESSION_UNAVAILABLE",
          session: saved.id,
          message: containing(`its session file ${file} is missing or belongs to another session`),
        },
      });
      assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a running session without starting the earlier valid new run", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "running" }] });
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    const id = launched.details.runs[0].session;
    await expectRejectedBatch(
      [{ task: "valid" }, { session: id, task: "continue" }],
      `Subagent session ${id} is already running.`,
    );
    assert.equal(sessions[0].prompt.mock.callCount(), 1);
    assert.equal(sessions[0].abort.mock.callCount(), 0);
  });

  it("rejects a duplicate continuation without starting either continuation or a new run", async () => {
    const saved = spec();
    h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
    await h.emit({ type: "session_start", reason: "startup" });
    await expectRejectedBatch(
      [
        { task: "valid" },
        { session: saved.id, task: "first" },
        { session: saved.id, task: "duplicate" },
      ],
      `Subagent session ${saved.id} is listed more than once.`,
    );
  });

  for (const row of [
    { model: "missing", message: 'Unknown or unavailable model "missing".' },
    {
      model: "shared",
      message: 'Model "shared" is ambiguous: openai/shared, other/shared. Use provider/id.',
    },
  ]) {
    it(`rejects model ${row.model} in a later item before dispatching valid items`, async () => {
      const { model: ref, message } = row;
      h.ctx.modelRegistry = modelRegistry([model(), model("shared"), model("shared", "other")]);
      const saved = spec();
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      await expectRejectedBatch(
        [
          { task: "valid" },
          { session: saved.id, task: "continue" },
          { task: "invalid model", model: ref },
        ],
        message,
      );
    });
  }

  const slashModels = [model("group/name", "demo"), model("name", "demo/group")];
  for (const ordered of [slashModels, [...slashModels].reverse()]) {
    for (const request of [
      { label: "qualified reference", model: "demo/group/name" },
      { label: "bare id", model: "name" },
      { label: "inherited first identity", inherited: slashModels[0] },
      { label: "inherited second identity", inherited: slashModels[1] },
    ]) {
      it(`rejects a colliding ${request.label} before dispatching the batch with ${ordered[0].provider} first`, async () => {
        h.ctx.modelRegistry = modelRegistry([model(), ...ordered]);
        h.ctx.model = request.inherited ?? model();
        const result = await expectRejectedBatch(
          [
            { task: "valid", model: "openai/unique" },
            { task: "ambiguous", model: request.model },
          ],
          'Model "demo/group/name" is ambiguous:',
        );
        assertShape(result.structuredContent, { error: "AMBIGUOUS_MODEL" });
      });
    }
  }

  for (const row of [
    {
      label: "non-reasoning model",
      reasoning: false,
      thinking: "high",
      explicit: true,
      expected: "off",
    },
    {
      label: "reasoning model without a level map",
      reasoning: true,
      thinking: "xhigh",
      explicit: true,
      expected: "high",
    },
    {
      label: "supported level",
      reasoning: true,
      thinking: "high",
      explicit: true,
      expected: "high",
    },
    {
      label: "default non-reasoning model",
      reasoning: false,
      thinking: "high",
      explicit: false,
      expected: "off",
    },
    {
      label: "default model and inherited level",
      reasoning: true,
      thinking: undefined,
      explicit: false,
      expected: "high",
    },
  ]) {
    it(`records the clamped thinking level for ${row.label}`, async () => {
      const { reasoning, thinking, explicit, expected } = row;
      const selected = { ...model("selected"), reasoning };
      h.ctx.modelRegistry = modelRegistry([selected]);
      h.ctx.model = explicit ? model("parent") : selected;
      h.getThinkingLevel.mock.mockImplementation(() => "xhigh");
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "thinking", model: explicit ? "openai/selected" : undefined, thinking }],
      });
      assertShape(launched.details.runs[0], {
        model: "openai/selected",
        thinking: expected,
      });
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assertPattern(
        h.appendEntry.mock.calls.map((call) => call.arguments),
        [[SESSION_ENTRY_TYPE, shape({ model: "openai/selected", thinking: expected })]],
      );
      assertPattern(
        sdk.createAgentSession.mock.calls.map((call) => call.arguments),
        containsItems([[shape({ model: selected, thinkingLevel: expected })]]),
      );
    });
  }

  for (const row of [
    { label: "default", request: undefined, tools: ["read", "bash", "codemode", "tool_search"] },
    { label: "empty replacement", request: [], tools: [] },
    {
      label: "deduplicated replacement",
      request: ["grep", "grep", "mcp__alpha__*", SUBAGENT_TOOL, CONTROL_TOOL],
      tools: ["grep", "mcp__alpha__*"],
    },
  ]) {
    it(`applies ${row.label} to new sessions without inheriting MCP tools`, async () => {
      const { request, tools } = row;
      h.setActiveTools([
        "read",
        "bash",
        "codemode",
        "tool_search",
        SUBAGENT_TOOL,
        CONTROL_TOOL,
        "mcp__alpha__ping",
        "mcp__beta__write",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
      ]);
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "scope", tools: request }],
      });
      const waiting = waitForRuns(launched);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assertPattern(
        sdk.createAgentSession.mock.calls.map((call) => call.arguments),
        containsItems([
          [
            shape({
              tools: [...tools, "mcp__"],
              excludeTools: [SUBAGENT_TOOL, CONTROL_TOOL],
            }),
          ],
        ]),
      );
      assertPattern(
        h.appendEntry.mock.calls.map((call) => call.arguments),
        [[SESSION_ENTRY_TYPE, shape({ tools })]],
      );
      sessions[0].finish(assistant());
      assertShape((await waiting).details.runs, [{ status: "done" }]);
      assert.equal(h.sendMessage.mock.callCount(), 0);
    });
  }

  it("collects unique subagent and MCP extension paths without excluding unrelated tools", async () => {
    const start = mock.method(SubagentRegistry.prototype, "start");
    h.getAllTools.mock.mockImplementation(() => [
      catalogTool(SUBAGENT_TOOL, "/extensions/subagent.ts"),
      catalogTool(CONTROL_TOOL, "/extensions/subagent.ts"),
      catalogTool("mcp__alpha__ping", "/extensions/mcp.ts"),
      catalogTool("mcp__alpha__write", "/extensions/mcp.ts"),
      catalogTool("mcp__beta__ping", "/extensions/beta.ts"),
      catalogTool("list_mcp_resources", "/extensions/resources.ts"),
      catalogTool("list_mcp_resource_templates", "/extensions/templates.ts"),
      catalogTool("read_mcp_resource", "/extensions/read-resource.ts"),
      catalogTool("read", "/extensions/read.ts"),
      catalogTool("mcp_status", "/extensions/status.ts"),
      catalogTool("codemode", "builtin:codemode"),
      catalogTool("tool_search", "builtin:tool-search"),
    ]);
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "extension provenance" }] });
    const waiting = waitForRuns(launched);
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.deepEqual(start.mock.calls[0].arguments[0].excludedExtensions, [
      "/extensions/subagent.ts",
      "/extensions/mcp.ts",
      "/extensions/beta.ts",
      "/extensions/resources.ts",
      "/extensions/templates.ts",
      "/extensions/read-resource.ts",
    ]);
    sessions[0].finish(assistant());
    assertShape((await waiting).details.runs, [{ status: "done" }]);
  });

  for (const row of [
    { codemode: "builtin:codemode", search: "builtin:tool-search", disabled: [] },
    {
      codemode: "builtin:codemode",
      search: "/third-party/tool-search.ts",
      disabled: ["tool-search"],
    },
    { codemode: "/third-party/codemode.ts", search: "builtin:tool-search", disabled: ["codemode"] },
    {
      codemode: "/third-party/codemode.ts",
      search: "/third-party/tool-search.ts",
      disabled: ["codemode", "tool-search"],
    },
  ]) {
    it(`identifies builtins by provenance: ${row.codemode} and ${row.search}`, async () => {
      const { codemode, search, disabled } = row;
      h.getAllTools.mock.mockImplementation(() => [
        catalogTool("codemode", codemode),
        catalogTool("tool_search", search),
      ]);
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "provenance" }] });
      const waiting = waitForRuns(launched);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assertPattern(
        loaders.map((loader) => [loader.options]),
        containsItems([[shape({ disabledBuiltinExtensions: disabled })]]),
      );
      sessions[0].finish(assistant());
      assertShape((await waiting).details.runs, [{ status: "done" }]);
    });
  }

  it("does not infer builtins from active tool names when they are absent from the catalog", async () => {
    h.setActiveTools(["codemode", "tool_search"]);
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "no builtins" }] });
    const waiting = waitForRuns(launched);
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assertPattern(
      loaders.map((loader) => [loader.options]),
      containsItems([[shape({ disabledBuiltinExtensions: ["codemode", "tool-search"] })]]),
    );
    sessions[0].finish(assistant());
    await waiting;
  });

  it("continues the same session with only a task and passes the current dispatch context", async () => {
    const start = mock.method(SubagentRegistry.prototype, "start");
    const check = mock.method(SubagentRegistry.prototype, "checkContinuable");
    const first = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first", name: "fixed", tools: ["read"] }],
    });
    const waiting = waitForRuns(first);
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    sessions[0].finish(assistant());
    const id = first.details.runs[0].session;
    await waiting;
    const current = stub<ExtensionToolContext>({
      ...h.ctx,
      executeTool: mock.fn<ExtensionToolContext["executeTool"]>(),
    });
    h.setActiveTools(["bash"]);
    const continued = await h.execute(
      SUBAGENT_TOOL,
      { runs: [{ session: id, task: "second" }] },
      undefined,
      undefined,
      current,
    );
    const waitingForContinuation = waitForRuns(continued);
    await waitFor(() => assert.equal(sessions[0].prompt.mock.callCount(), 2));
    assert.equal(start.mock.calls[0].arguments[0].parent.tools, h.ctx.tools);
    assert.equal(check.mock.calls[0].arguments[0].parent.tools, current.tools);
    assert.equal(start.mock.calls[1].arguments[0].parent.tools, current.tools);
    const firstDispatchId = first.details.runs[0].dispatchId;
    const continuedDispatchId = continued.details.runs[0].dispatchId;
    assert.ok(continuedDispatchId);
    assert.notEqual(continuedDispatchId, firstDispatchId);
    assert.deepEqual(start.mock.calls[1].arguments.slice(1), [id, "second", continuedDispatchId]);
    assert.deepEqual(sessions[0].prompt.mock.calls.at(-1)?.arguments, [
      "second",
      {
        expandPromptTemplates: false,
        source: "extension",
      },
    ]);
    sessions[0].finish(assistant());
    assertShape((await waitingForContinuation).details.runs, [
      { session: id, name: "fixed", task: "second", status: "done" },
    ]);
    assert.equal(sdk.createAgentSession.mock.callCount(), 1);
    assert.equal(sessions[0].setModel.mock.callCount(), 0);
    assert.equal(sessions[0].setThinkingLevel.mock.callCount(), 0);
    assert.equal(h.appendEntry.mock.callCount(), 1);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  for (const row of ["codemode", "tool-search"]) {
    it(`rejects the entire batch when builtin ${JSON.stringify(row)} changes before a continuation`, async () => {
      const changed = row;
      h.getAllTools.mock.mockImplementation(() => [
        catalogTool("codemode", "builtin:codemode"),
        catalogTool("tool_search", "builtin:tool-search"),
      ]);
      const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }] });
      const waiting = waitForRuns(first);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish(assistant());
      const id = first.details.runs[0].session;
      await waiting;
      h.getAllTools.mock.mockImplementation(() => [
        catalogTool("codemode", changed === "codemode" ? "/replacement.ts" : "builtin:codemode"),
        catalogTool(
          "tool_search",
          changed === "tool-search" ? "/replacement.ts" : "builtin:tool-search",
        ),
      ]);
      await expectRejectedBatch(
        [{ task: "valid new run" }, { session: id, task: "continue" }],
        `Subagent session ${id} was created under settings that have changed since (built-in extensions or project trust); start a new session.`,
      );
      assert.equal(sessions[0].prompt.mock.callCount(), 1);
    });
  }

  it("refuses to open a queued restored session if its cwd loses trust after batch validation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-queued-trust-"));
    try {
      let trusted = true;
      trustGet.mock.mockImplementation((path) => (path === cwd ? trusted : null));
      mock
        .method(h.ctx.sessionManager, "getSessionFile")
        .mock.mockImplementation(() => "/sessions/parent.jsonl");
      const first = await h.execute(SUBAGENT_TOOL, { runs: [{ cwd, task: "save a session" }] });
      const waiting = waitForRuns(first);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const file = sessions[0].sessionFile;
      assert.notEqual(file, undefined);
      sessions[0].finish(assistant());
      const id = first.details.runs[0].session;
      await waiting;
      h.branch.push(
        entry("saved", SESSION_ENTRY_TYPE, h.appendEntry.mock.calls.at(-1)?.arguments?.[1]),
      );
      await h.emit({ type: "session_start", reason: "resume" });

      await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: 4 }, (_, index) => ({ task: `hold slot ${index}` })),
      });
      await waitFor(() => {
        assert.equal(
          sessions.slice(1).filter((session) => session.prompt.mock.calls.length).length,
          4,
        );
      });
      const queued = await h.execute(SUBAGENT_TOOL, {
        runs: [{ session: id, task: "continue after slot frees" }],
      });
      assertShape(queued.details.runs, [{ session: id, status: "queued" }]);

      trusted = false;
      sessions[1].finish();
      await waitForState(async () => {
        const peek = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
        assertPattern(peek.content, [{ type: "text", text: matching(/: failed\b/) }]);
      });
      const result = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
      assertShape(result.details.runs, [
        {
          session: id,
          status: "failed",
          error: containing("settings that have changed"),
        },
      ]);
      assert.ok(
        !sdk.SessionManager.open.mock.calls
          .map((call) => call.arguments)
          .some((args) => isDeepStrictEqual(args, [file])),
      );
      const prompts = sessions
        .slice(1)
        .filter((session) => session.sessionFile === file)
        .flatMap((session) => session.prompt.mock.calls);
      assert.equal(prompts.length, 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("renders the model, thinking and current activity on two widget lines", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "track widget", name: "worker", model: "unique", thinking: "high" }],
    });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const widget = h.widget;
    if (!widget) throw new Error("Expected a background widget");
    const initial = widget.render(240);
    assert.equal(initial.length, 2);
    assert.ok(initial[0].includes(`worker · ${launched.details.runs[0].session} · unique (high)`));
    assert.ok(!initial[0].includes("openai/"));
    assert.equal(initial[1], "  starting");

    sessions[0].endTurn(assistant({ provider: "anthropic", model: "reported-model" }));
    const updated = widget.render(240);
    assert.equal(updated.length, 2);
    assert.ok(updated[0].includes("reported-model (high) · 1 turn · $10.00 · ctx:100"));
    assert.ok(!updated[0].includes("unique"));
    assert.equal(updated[1], "  Task complete");
    sessions[0].finish();
    await h.execute(CONTROL_TOOL, { action: "wait" });
  });

  it("keeps two width-bounded lines per active run", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: Array.from({ length: 5 }, (_, index) => ({
        task: "work",
        name: `worker-${index}-${"界😀".repeat(20)}`,
      })),
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 4),
    );
    const widget = h.widget;
    if (!widget) throw new Error("Expected a background widget");
    const initial = widget.render(240);
    assert.equal(initial.length, 10);
    for (let index = 0; index < 5; index++) {
      assert.ok(initial[index * 2].includes(launched.details.runs[index].session));
      assert.equal(initial[index * 2 + 1], index === 4 ? "  queued" : "  starting");
    }
    sessions[0].emit({
      type: "message_end",
      message: assistant({
        content: [
          {
            type: "toolCall",
            id: "read-call",
            name: "read",
            arguments: { path: "/workspace/source.ts", offset: 2, limit: 3 },
          },
        ],
      }),
    });
    sessions[1].emit({
      type: "message_end",
      message: assistant({
        content: [{ type: "text", text: `  Current\n activity   ${"界😀".repeat(100)}` }],
      }),
    });
    const updated = widget.render(240);
    assert.ok(updated[1].includes("  read /workspace/source.ts:2-4"));
    assert.match(updated[3], /^ {2}Current activity /);
    for (const width of [12, 40, 80]) {
      const lines = widget.render(width);
      assert.equal(lines.length, 10);
      for (const line of lines) assert.ok(visibleWidth(line) <= width);
    }
    await h.execute(CONTROL_TOOL, { action: "stop" });
  });

  for (const row of ["\n", "\r\n", "\t\r\n"]) {
    it(`keeps multiline bash activity on one widget row for separator ${JSON.stringify(row)}`, async () => {
      const separator = row;
      await h.emit({ type: "session_start", reason: "startup" });
      await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "inspect changes", name: "first" },
          { task: "review changes", name: "second" },
        ],
      });
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
      );
      sessions[0].emit({
        type: "message_end",
        message: assistant({
          content: [
            {
              type: "toolCall",
              id: "bash-call",
              name: "bash",
              arguments: { command: `rm -- a.ts${separator}git status --short` },
            },
          ],
        }),
      });
      const widget = h.widget;
      if (!widget) throw new Error("Expected a background widget");
      assertPattern(
        h.setWidget.mock.calls.map((call) => call.arguments),
        containsItems([
          [
            UI_KEY,
            isFunction,
            {
              placement: "belowEditor",
            },
          ],
        ]),
      );
      assert.equal(widget.render(80)[1], "  $ rm -- a.ts git status --short");
      for (const width of [12, 40, 80]) {
        const lines = widget.render(width);
        assert.equal(lines.length, 4);
        for (const line of lines) {
          assert.doesNotMatch(line, /[\t\r\n]/);
          assert.ok(visibleWidth(line) <= width);
        }
        assert.match(lines[0], /^⏳ first/);
        assert.match(lines[2], /^⏳ second/);
      }
      await h.execute(CONTROL_TOOL, { action: "stop" });
    });
  }

  it("reports text cut short by the output token limit as partial output", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "Inspect the changes" }] });
    const waiting = waitForRuns(launched);
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const output = "I found an issue in";
    sessions[0].finish(
      assistant({ stopReason: "length", content: [{ type: "text", text: output }] }),
    );

    const result = await waiting;
    const [{ session, dispatchId }] = launched.details.runs;
    assertShape(result.details.runs, [{ status: "failed", output }]);
    assertPattern(result.content, [
      {
        type: "text",
        text: containing(`[output ${session} ${dispatchId} — partial, not final]\n${output}`),
      },
    ]);
    assert.deepEqual(result.structuredContent, {
      runs: [
        {
          dispatchId,
          session,
          name: "Inspect the changes",
          status: "failed",
          error: "OUTPUT_TOKEN_LIMIT",
          message: "The output token limit cut the reply short.",
          partialOutput: output,
        },
      ],
    });
  });

  for (const row of [
    { expanded: false, outputPad: 0, count: 1 },
    { expanded: false, outputPad: 4, count: 2 },
    { expanded: true, outputPad: 0, count: 2 },
    { expanded: true, outputPad: 4, count: 1 },
  ]) {
    it(`renders ${row.count} background results with expanded=${row.expanded} and outputPad=${row.outputPad}`, async () => {
      const options = row;
      const task = "Inspect renderer wiring";
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: options.count }, (_, index) => ({
          task,
          name: `worker-${index}`,
        })),
      });
      await waitFor(() =>
        assert.equal(
          sessions.filter((session) => session.prompt.mock.calls.length).length,
          options.count,
        ),
      );
      for (let index = 0; index < options.count; index++) {
        sessions[index].finish(
          assistant({
            content: [
              {
                type: "text",
                text: `First line ${index}\nSecond line\nThird line\nExpanded detail`,
              },
            ],
          }),
        );
      }
      await expectFinished(launched.details.runs.map((run) => run.session));
      await h.emit({ type: "agent_settled", aborted: false });
      assert.equal(h.sendMessage.mock.callCount(), 1);

      initTheme("dark", false);
      const [, render] = h.registerMessageRenderer.mock.calls[0].arguments;
      const renderOptions = { ...options, ...hints };
      const card = render(
        { ...h.sendMessage.mock.calls[0].arguments[0], role: "custom", timestamp: 0 },
        renderOptions,
        h.ctx.ui.theme,
      );
      if (!card) throw new Error("Expected a background result card");
      const lines = card.render(160).map((line) => stripVTControlCharacters(line).trimEnd());
      const text = lines.join("\n");
      for (let index = 0; index < options.count; index++) {
        assert.equal(
          lines.find((line) => line.includes(`worker-${index}`))?.match(/^ */)?.[0],
          " ".repeat(options.outputPad),
        );
        assert.ok(text.includes(`First line ${index}`));
      }
      assert.equal(text.includes(task), options.expanded);
      assert.equal(text.includes("Expanded detail"), options.expanded);
    });
  }

  for (const row of [false, true]) {
    it(`returns no background result card without details, expanded=${JSON.stringify(row)}`, () => {
      const expanded = row;
      const [, render] = h.registerMessageRenderer.mock.calls[0].arguments;
      const renderOptions = { expanded, outputPad: 4, ...hints };
      assert.equal(
        render(
          {
            role: "custom",
            customType: RESULT_MESSAGE_TYPE,
            content: "No details",
            display: true,
            timestamp: 0,
          },
          renderOptions,
          h.ctx.ui.theme,
        ),
        undefined,
      );
    });
  }

  it("returns a startup receipt before completing any run", async () => {
    fakeTimers();
    const { promise: opening, resolve: release } = Promise.withResolvers<void>();
    const create = sdk.createAgentSession;
    sdk.createAgentSession.mock.mockImplementationOnce(async (options) => {
      await opening;
      return create(options);
    });
    const parent = new AbortController();
    const onUpdate = mock.fn();
    const returned = mock.fn<(result: AgentToolResult<Details>) => void>();
    const launching = h.execute(
      SUBAGENT_TOOL,
      {
        runs: [
          { task: "first", name: "alpha" },
          { task: "second", name: "beta" },
        ],
      },
      parent.signal,
      onUpdate,
    );
    void launching.then(returned);
    try {
      await advance(0);
      assert.equal(returned.mock.callCount(), 1);
      assert.equal(sdk.createAgentSession.mock.callCount(), 2);
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 1);
    } finally {
      release();
    }
    const receipt = await launching;
    assert.equal(receipt.details.runs.length, 2);
    const [alpha, beta] = receipt.details.runs;
    assert.notEqual(alpha.session, beta.session);
    assert.ok(alpha.dispatchId);
    assert.equal(alpha.dispatchId, beta.dispatchId);
    assert.deepEqual(receipt.content, [
      {
        type: "text",
        text: `Started 2 background runs (dispatchId ${alpha.dispatchId})\n- alpha: session ${alpha.session}\n- beta: session ${beta.session}\n\nUnclaimed results arrive together when you end your turn. Use subagent_control to wait early.`,
      },
    ]);
    assert.deepEqual(receipt.structuredContent, {
      dispatchId: alpha.dispatchId,
      sessions: [alpha.session, beta.session],
    });
    assert.equal(receipt.usage, undefined);
    for (const run of [alpha, beta]) {
      assert.equal(run.output, "");
      assert.ok(["queued", "running"].includes(run.status));
      assert.ok(!("background" in run));
    }
    await advance(0);
    assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2);
    assert.equal(h.sendMessage.mock.callCount(), 0);

    parent.abort();
    const waiting = waitForRuns(receipt);
    for (const session of sessions) {
      assert.equal(session.abort.mock.callCount(), 0);
      session.finish(assistant());
    }
    const finished = await waiting;
    assertShape(
      finished.details.runs,
      [alpha, beta].map(({ session }) => ({ session, status: "done", output: "Task complete" })),
    );
    for (const run of finished.details.runs) assert.ok(!("background" in run));
    assert.deepEqual(finished.usage, usage(2));
    assert.equal(onUpdate.mock.callCount(), 0);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("rejects a pre-aborted launch before creating or starting any run", async () => {
    const create = mock.method(SubagentRegistry.prototype, "create");
    const start = mock.method(SubagentRegistry.prototype, "start");
    const parent = new AbortController();
    const reason = new Error("Dispatch was cancelled");
    parent.abort(reason);

    await assert.rejects(
      h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }, { task: "second" }] }, parent.signal),
      (error) => {
        assert.equal(error, reason);
        return true;
      },
    );
    assert.equal(create.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    assert.equal(h.appendEntry.mock.callCount(), 0);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("waits for cleanup when stopping running and queued sessions together", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: Array.from({ length: 5 }, (_, index) => ({ task: `worker ${index + 1}` })),
    });
    const ids = launched.details.runs.map((run) => run.session);
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 4),
    );
    const returned = mock.fn();
    sessions[0].abort.mock.mockImplementationOnce(async () => {});
    const stopping = h.execute(CONTROL_TOOL, { action: "stop", sessions: ids });
    void stopping.then(returned);
    try {
      await waitFor(() => {
        for (const session of sessions) assert.equal(session.abort.mock.callCount(), 1);
      });
      assert.equal(returned.mock.callCount(), 0);
    } finally {
      sessions[0].finish();
    }
    const result = await stopping;
    assertShape(
      result.details.runs,
      ids.map((session) => ({ session, status: "aborted" })),
    );
    assert.equal(sdk.createAgentSession.mock.callCount(), 4);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("leaves a result for follow-up when wait times out during input cleanup", async () => {
    fakeTimers();
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "work" }] });
    const [{ session: id }] = launched.details.runs;
    await advance(0);
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [id], timeout: 5 });
    const { promise: input, resolve: release } = Promise.withResolvers<void>();
    sessions[0].steer.mock.mockImplementationOnce(async () => {
      await input;
      return "queued";
    });
    const steering = h.execute(CONTROL_TOOL, {
      action: "steer",
      sessions: [id],
      message: "late input",
    });
    try {
      await advance(0);
      assert.equal(sessions[0].steer.mock.callCount(), 1);
      sessions[0].finish(assistant());
      await advance(0);
      const duringCleanup = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
      assertShape(duringCleanup.details.runs, [{ session: id, status: "done" }]);
      await advance(5000);
      const result = await waiting;
      assertShape(result.content, [
        { type: "text", text: containing("wait (timeout: Waited 5s; 1 run") },
      ]);
      assert.deepEqual(result.details.runs, []);
      assert.deepEqual(result.usage, usage(0));
      assert.equal(h.sendMessage.mock.callCount(), 0);
    } finally {
      release();
    }
    assertShape(await steering, {
      isError: true,
      content: [
        { type: "text", text: `Not running: ${id}. Continue a finished session with subagent.` },
      ],
      structuredContent: {
        error: "NO_RUNNING_SUBAGENTS",
        skipped: [id],
      },
    });
    await advance(0);
    assertPattern(
      h.sendMessage.mock.calls.map((call) => call.arguments),
      [
        [
          shape({
            details: { runs: [shape({ session: id, status: "done" })] },
          }),
          { deliverAs: "followUp", triggerTurn: true },
        ],
      ],
    );
  });

  it("delivers an unclaimed background result as a follow-up", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "background task", name: "worker" }],
    });
    assert.equal(launched.usage, undefined);
    assert.notEqual(launched.details.runs[0].status, "done");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].finish(assistant());
    await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
    assertPattern(
      h.sendMessage.mock.calls.map((call) => call.arguments),
      containsItems([
        [
          {
            customType: RESULT_MESSAGE_TYPE,
            display: true,
            content: `Background subagent finished.\n\n### worker (session ${launched.details.runs[0].session}, dispatchId ${launched.details.runs[0].dispatchId}): done\n\nTask complete`,
            details: {
              runs: [
                shape({
                  session: launched.details.runs[0].session,
                  status: "done",
                  usage: shape(usage()),
                }),
              ],
            },
          },
          { deliverAs: "followUp", triggerTurn: true },
        ],
      ]),
    );
    assert.equal(launched.details.runs[0].output, "");
  });

  it("collects outstanding work across dispatches once, without claiming its usage", async () => {
    await h.emit({ type: "agent_start" });
    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "early" }, { task: "later" }] });
    const second = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "last" }] });
    const ids = [...first.details.runs, ...second.details.runs].map(({ session }) => session);
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 3),
    );

    sessions[0].finish(assistant());
    await expectFinished([ids[0]]);
    const resumed = mock.fn();
    const joining = h.emit(turnEnd()).then(resumed);
    sessions[1].finish(assistant());
    await expectFinished(ids.slice(0, 2));
    assert.equal(resumed.mock.callCount(), 0);
    sessions[2].finish(assistant());
    await joining;

    assertShape(await h.emit(beforeSettle()), {
      entries: [
        { customType: RESULT_MESSAGE_TYPE, details: { runs: ids.map((session) => ({ session })) } },
      ],
      continue: true,
    });
    assert.equal(await h.emit(beforeSettle()), undefined);
    assert.equal(h.sendMessage.mock.callCount(), 0);
    assert.deepEqual((await waitForRuns(second)).usage, usage());
    assert.deepEqual((await waitForRuns(second)).usage, usage(0));
  });

  it("lets the parent continue for tools, queued input and extensions and exit on failure", async () => {
    await h.emit({ type: "agent_start" });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "in progress" }] });
    const tool = stub<TurnEndEvent["toolResults"][number]>({ role: "toolResult" });
    await h.emit(turnEnd({ toolResults: [tool] }));
    await h.emit(turnEnd({ continue: true }));
    await h.emit(turnEnd({ outcome: "aborted" }));
    await h.emit(turnEnd({ outcome: "error" }));
    h.hasPendingMessages.mock.mockImplementationOnce(() => true);
    await h.emit(turnEnd());
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("releases the parent on input so it can claim a result before the next automatic delivery", async () => {
    await h.emit({ type: "agent_start" });
    const launch = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "A" }, { task: "B" }] });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const joining = h.emit(turnEnd());
    await h.emit({
      type: "input",
      text: "Use A first",
      source: "interactive",
      streamingBehavior: "steer",
    });
    h.hasPendingMessages.mock.mockImplementationOnce(() => true);
    await joining;
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", until: "any" });
    sessions[0].finish(assistant());
    assertShape((await waiting).details.runs, [{ session: launch.details.runs[0].session }]);
    const next = h.emit(turnEnd());
    sessions[1].finish(assistant());
    await next;
    assertShape(await h.emit(beforeSettle()), {
      entries: [{ details: { runs: [{ session: launch.details.runs[1].session }] } }],
    });
  });

  it("keeps waiting after intercepted input and notices delayed queueing on child activity", async () => {
    await h.emit({ type: "agent_start" });
    const launch = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const resumed = mock.fn();
    const joining = h.emit(turnEnd()).then(resumed);
    const input = { type: "input", source: "interactive", streamingBehavior: "followUp" } as const;
    await h.emit({ ...input, text: "Handled by another extension" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(resumed.mock.callCount(), 0);
    sessions[0].finish(assistant());
    await expectFinished([launch.details.runs[0].session]);
    assert.equal(resumed.mock.callCount(), 0);

    await h.emit({ ...input, text: "Slow input hook" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(resumed.mock.callCount(), 0);
    h.hasPendingMessages.mock.mockImplementationOnce(() => true);
    sessions[1].emit({
      type: "tool_execution_start",
      toolCallId: "call",
      toolName: "read",
      args: {},
    });
    await joining;
    assert.equal(sessions[1].abort.mock.callCount(), 0);
  });

  it("releases the parent on Esc and records a late result without waking it", async () => {
    await h.emit({ type: "agent_start" });
    const launch = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "keep working" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const joining = h.emit(turnEnd());
    h.parent.abort();
    await joining;
    await h.emit({ type: "agent_settled", aborted: true });
    assert.equal(sessions[0].abort.mock.callCount(), 0);
    sessions[0].finish(assistant());
    await expectFinished([launch.details.runs[0].session]);
    assertPattern(
      h.sendMessage.mock.calls.map((call) => call.arguments),
      [[shape({ customType: RESULT_MESSAGE_TYPE }), { deliverAs: "followUp", triggerTurn: false }]],
    );
  });

  it("releases a turn on branch replacement without delivering the retiring run to the new branch", async () => {
    await h.emit({ type: "agent_start" });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const joining = h.emit(turnEnd());
    await h.emit({ type: "session_tree", oldLeafId: "old", newLeafId: "new" });
    await joining;
    assert.equal(await h.emit(beforeSettle()), undefined);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("batches two completed background runs at the busy agent's settlement boundary", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "first", name: "alpha" },
        { task: "second", name: "beta" },
      ],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    sessions[0].finish(assistant({ content: [{ type: "text", text: "A result" }] }));
    await expectFinished([ids[0]]);
    sessions[1].finish(assistant({ content: [{ type: "text", text: "B result" }] }));
    await expectFinished(ids);
    assert.equal(h.sendMessage.mock.callCount(), 0);
    const dispatchId = launched.details.runs[0].dispatchId;
    assertPattern(await h.emit(beforeSettle()), {
      entries: [
        {
          type: "custom_message",
          customType: RESULT_MESSAGE_TYPE,
          display: true,
          content: `Background subagents finished.\n\n### alpha (session ${ids[0]}, dispatchId ${dispatchId}): done\n\nA result\n\n---\n\n### beta (session ${ids[1]}, dispatchId ${dispatchId}): done\n\nB result`,
          details: {
            runs: [
              shape({ session: ids[0], output: "A result" }),
              shape({ session: ids[1], output: "B result" }),
            ],
          },
        },
      ],
      continue: true,
    });
    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("preserves earlier extensions' settlement entries before the background result", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "background work" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].finish(assistant());
    const id = launched.details.runs[0].session;
    await expectFinished([id]);

    const earlierEntry = {
      type: "custom_message",
      customType: "earlier-extension",
      content: "Earlier extension result",
      display: true,
    } satisfies AgentBeforeSettleEvent["entries"][number];
    const event = { ...beforeSettle(), entries: [earlierEntry] };
    assertPattern(await h.emit(event), {
      entries: [
        earlierEntry,
        shape({
          type: "custom_message",
          customType: RESULT_MESSAGE_TYPE,
          details: { runs: [shape({ session: id, status: "done" })] },
        }),
      ],
      continue: true,
    });
  });

  it("holds a background completion arriving after before_agent_start so wait can claim it", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "background work" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const id = launched.details.runs[0].session;
    await h.emit({
      type: "before_agent_start",
      messageType: "user",
      prompt: "Next turn",
      systemPrompt: "Prompt",
      systemPromptOptions: stub<BeforeAgentStartEvent["systemPromptOptions"]>({ sections: {} }),
    });
    sessions[0].finish(assistant());
    await expectFinished([id]);
    assert.equal(h.sendMessage.mock.callCount(), 0);
    await h.emit({ type: "agent_start" });
    const waited = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
    assertShape(waited.details.runs, [{ session: id, status: "done" }]);
    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("treats an immediate follow-up as a busy agent until settlement", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    sessions[0].finish(assistant());
    await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
    sessions[1].finish(assistant());
    await expectFinished(ids);
    assert.equal(h.sendMessage.mock.callCount(), 1);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 2);
    assertPattern(h.sendMessage.mock.calls[1].arguments, [
      shape({
        details: { runs: [shape({ session: ids[1] })] },
      }),
      { deliverAs: "followUp", triggerTurn: true },
    ]);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 2);
  });

  it("delivers pending results with a follow-up turn after an error", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "pending delivery" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].finish(assistant());
    const id = launched.details.runs[0].session;
    await expectFinished([id]);
    assert.equal(await h.emit(beforeSettle("error")), undefined);
    assert.equal(h.sendMessage.mock.callCount(), 0);
    await h.emit({ type: "agent_settled", aborted: false });
    assertPattern(
      h.sendMessage.mock.calls.map((call) => call.arguments),
      [
        [
          shape({ details: { runs: [shape({ session: id })] } }),
          { deliverAs: "followUp", triggerTurn: true },
        ],
      ],
    );
    assert.equal(await h.emit(beforeSettle()), undefined);
  });

  for (const row of [
    { type: "session_start", reason: "resume" },
    { type: "session_tree", oldLeafId: "old", newLeafId: "new" },
  ] satisfies HarnessEvent[]) {
    it(`delivers pending results without a turn after Esc before ${row.type}`, async () => {
      const event = row;
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "pending delivery" }] });
      const id = launched.details.runs[0].session;
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish(assistant());
      await expectFinished([id]);
      assert.equal(await h.emit(beforeSettle("aborted")), undefined);
      assert.equal(h.sendMessage.mock.callCount(), 0);

      await h.emit({ type: "agent_settled", aborted: true });
      assertPattern(
        h.sendMessage.mock.calls.map((call) => call.arguments),
        [
          [
            shape({
              customType: RESULT_MESSAGE_TYPE,
              details: { runs: [shape({ session: id })] },
            }),
            { deliverAs: "followUp", triggerTurn: false },
          ],
        ],
      );
      assert.deepEqual((await h.execute(CONTROL_TOOL, { action: "wait" })).details.runs, []);

      await h.emit(event);
      assert.equal(h.sendMessage.mock.callCount(), 1);
    });
  }

  for (const row of [
    { interrupted: false, explicit: true },
    { interrupted: true, explicit: true },
    { interrupted: true, explicit: false },
  ]) {
    it(`removes returned runs from pending delivery after wait, interrupted=${row.interrupted} explicit=${row.explicit}`, async () => {
      const { interrupted, explicit } = row;
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "already finished" }, { task: "still running" }],
      });
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
      );
      const ids = launched.details.runs.map((run) => run.session);
      sessions[0].finish(assistant({ content: [{ type: "text", text: "First result" }] }));
      await expectFinished([ids[0]]);
      const controller = new AbortController();
      const waiting = h.execute(
        CONTROL_TOOL,
        {
          action: "wait",
          ...(explicit ? { sessions: interrupted ? ids : [ids[0]] } : {}),
        },
        controller.signal,
      );
      if (interrupted) controller.abort();
      const result = await waiting;
      assertShape(result.details.runs, [
        { session: ids[0], status: "done", output: "First result" },
      ]);
      assertPattern(result.content, [{ type: "text", text: containing("First result") }]);
      assert.deepEqual(result.usage, usage());
      if (interrupted) {
        assertShape(result.content[0], {
          type: "text",
          text: containing(
            "wait (interrupted: Stopped waiting; 1 run(s) continue in the background)",
          ),
        });
        assertShape(result.structuredContent, {
          reason: "interrupted",
          runs: [
            { session: ids[0], status: "done", output: "First result" },
            { session: ids[1], status: "running" },
          ],
        });
        assert.equal(sessions[1].abort.mock.callCount(), 0);
        assertShape(
          (await h.execute(CONTROL_TOOL, { action: "peek", sessions: [ids[1]] })).details.runs,
          [{ session: ids[1], status: "running" }],
        );
      }
      assert.deepEqual(
        (await h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[0]] })).usage,
        usage(0),
      );
      assert.equal(await h.emit(beforeSettle()), undefined);
      await h.emit({ type: "agent_settled", aborted: false });
      assert.equal(h.sendMessage.mock.callCount(), 0);

      await h.emit({ type: "agent_start" });
      sessions[1].finish(assistant());
      await expectFinished(ids);
      assertShape(await h.emit(beforeSettle()), {
        entries: [{ details: { runs: [shape({ session: ids[1] })] } }],
        continue: true,
      });
      await h.emit({ type: "agent_settled", aborted: false });
      assert.equal(h.sendMessage.mock.callCount(), 0);
    });
  }

  it("removes pending results by run identity when the same session runs again", async () => {
    await h.emit({ type: "agent_start" });
    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }] });
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    const id = first.details.runs[0].session;
    sessions[0].finish(assistant({ content: [{ type: "text", text: "First result" }] }));
    await expectFinished([id]);
    await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: "second" }] });
    await waitFor(() => assert.equal(sessions[0].prompt.mock.callCount(), 2));
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
    sessions[0].finish(assistant({ content: [{ type: "text", text: "Second result" }] }));
    assertShape((await waiting).details.runs, [{ session: id, output: "Second result" }]);
    assertShape(await h.emit(beforeSettle()), {
      entries: [{ details: { runs: [shape({ session: id, output: "First result" })] } }],
      continue: true,
    });
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  for (const row of [
    { type: "session_start", reason: "fork" },
    { type: "session_tree", oldLeafId: "old", newLeafId: "new" },
  ] satisfies HarnessEvent[]) {
    it(`discards pending results and resets busy state on ${row.type}`, async () => {
      const event = row;
      await h.emit({ type: "agent_start" });
      const old = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish(assistant());
      await expectFinished(old.details.runs.map((run) => run.session));
      await h.emit(event);
      assert.equal(await h.emit(beforeSettle()), undefined);
      assert.equal(h.sendMessage.mock.callCount(), 0);
      const fresh = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "new branch" }] });
      await waitFor(() => assert.ok(sessions[1]?.prompt.mock.callCount()));
      sessions[1].finish(assistant());
      await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
      assertPattern(h.sendMessage.mock.calls[0].arguments[0].details, {
        runs: [shape({ session: fresh.details.runs[0].session })],
      });
      await h.emit({ type: "agent_settled", aborted: false });
      assert.equal(h.sendMessage.mock.callCount(), 1);
    });
  }

  it("wait claims only the selected run and suppresses its follow-up", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "claimed" }, { task: "unclaimed" }],
    });
    await waitFor(() => assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 2));
    const claimedId = launched.details.runs[0].session;
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [claimedId] });
    sessions[0].finish(assistant());
    const result = await waiting;
    assertShape(result.details.runs, [{ session: claimedId, status: "done" }]);
    assert.equal(h.sendMessage.mock.callCount(), 0);
    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
    sessions[1].finish(assistant());
    await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
    assertShape(h.sendMessage.mock.calls[0].arguments[0].details, {
      runs: [{ session: launched.details.runs[1].session }],
    });
  });

  it("times out a wait after the requested seconds without aborting either running session", async () => {
    fakeTimers();
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "work" }, { task: "review" }],
    });
    await advance(0);
    assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2);
    const ids = launched.details.runs.map((run) => run.session);
    const dispatchId = launched.details.runs[0].dispatchId;
    const returned = mock.fn();
    const waiting = h
      .execute(CONTROL_TOOL, { action: "wait", sessions: ids, timeout: 5 })
      .then(returned);
    await advance(4999);
    assert.equal(returned.mock.callCount(), 0);
    await advance(1);
    await waiting;
    assertPattern(
      returned.mock.calls.map((call) => call.arguments),
      [
        [
          shape({
            content: [
              {
                type: "text",
                text: containing(
                  `wait (timeout: Waited 5s; 2 run(s) are still running in the background)\n- work (session ${ids[0]}, dispatchId ${dispatchId}) running, for 5s\n- review (session ${ids[1]}, dispatchId ${dispatchId}) running, for 5s`,
                ),
              },
            ],
            details: { runs: [] },
            structuredContent: {
              reason: "timeout",
              runs: [
                { dispatchId, session: ids[0], name: "work", status: "running" },
                { dispatchId, session: ids[1], name: "review", status: "running" },
              ],
            },
            usage: usage(0),
          }),
        ],
      ],
    );
    assertShape(
      (await h.execute(CONTROL_TOOL, { action: "peek", sessions: ids })).details.runs,
      ids.map((session) => ({ session, status: "running" })),
    );
    for (const session of sessions) assert.equal(session.abort.mock.callCount(), 0);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("returns finished results at timeout and delivers only the remaining run as a follow-up", async () => {
    fakeTimers();
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "first", name: "finished" },
        { task: "second", name: "running" },
      ],
    });
    await advance(0);
    assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2);
    const ids = launched.details.runs.map((run) => run.session);
    const dispatchId = launched.details.runs[0].dispatchId;
    sessions[0].finish(assistant({ content: [{ type: "text", text: "A result" }] }));
    await advance(0);
    await expectFinished([ids[0]]);
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids, timeout: 5 });
    await advance(5000);
    const result = await waiting;
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: [
          "wait (timeout: Waited 5s; 1 run(s) are still running in the background)",
          `- finished (session ${ids[0]}, dispatchId ${dispatchId}) done`,
          `- running (session ${ids[1]}, dispatchId ${dispatchId}) running, for 5s`,
          "Continue independent work or end your turn for automatic delivery of the remaining results.",
          "",
          `[output ${ids[0]} ${dispatchId}]`,
          "A result",
        ].join("\n"),
      },
    ]);
    assertShape(result.details.runs, [{ session: ids[0], status: "done", output: "A result" }]);
    assert.deepEqual(result.usage, usage());
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[0]] })).usage,
      usage(0),
    );
    assert.equal(sessions[1].abort.mock.callCount(), 0);
    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);

    sessions[1].finish(assistant({ content: [{ type: "text", text: "B result" }] }));
    await advance(0);
    assertPattern(
      h.sendMessage.mock.calls.map((call) => call.arguments),
      [
        [
          shape({
            customType: RESULT_MESSAGE_TYPE,
            content: containing("B result"),
            details: {
              runs: [shape({ session: ids[1], status: "done", output: "B result" })],
            },
          }),
          { deliverAs: "followUp", triggerTurn: true },
        ],
      ],
    );
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 1);
    assert.equal(result.details.runs.length, 1);
  });

  it("clears the timeout when all targeted runs finish first and returns no timeout note", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    fakeTimers();
    const returned = mock.fn();
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids, timeout: 5 });
    void waiting.then(returned);
    assert.equal(timerCount(), 1);
    await advance(1000);
    sessions[0].finish(assistant());
    await advance(0);
    assert.equal(returned.mock.callCount(), 0);
    assert.equal(timerCount(), 1);
    sessions[1].finish(assistant());
    await advance(0);
    const result = await waiting;
    assertShape(
      result.details.runs,
      ids.map((id) => ({ session: id, status: "done" })),
    );
    assertPattern(result.content, [{ type: "text", text: excluding("Waited") }]);
    assert.deepEqual(result.usage, usage(2));
    assert.equal(timerCount(), 0);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("returns as soon as one run finishes for wait with until='any' and summarizes remaining runs", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "fast task", name: "scout" },
        { task: "slow task", name: "worker" },
        { task: "review task", name: "reviewer" },
      ],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 3),
    );
    const [fastId, slowId, reviewId] = launched.details.runs.map((run) => run.session);
    const dispatchId = launched.details.runs[0].dispatchId;

    sessions[1].emit({
      type: "message_end",
      message: assistant({
        stopReason: "toolUse",
        usage: usage(2),
        content: [
          { type: "toolCall", id: "slow-bash", name: "bash", arguments: { command: "npm test" } },
        ],
      }),
    });
    sessions[1].emit({
      type: "tool_execution_start",
      toolCallId: "slow-bash",
      toolName: "bash",
      args: {},
    });

    const waiting = h.execute(CONTROL_TOOL, { action: "wait", until: "any" });
    sessions[0].finish(assistant({ content: [{ type: "text", text: "Scout findings" }] }));
    const result = await waiting;

    assertShape(result.details.runs, [
      { session: fastId, status: "done", output: "Scout findings" },
    ]);
    assert.deepEqual(result.usage, usage());
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    assert.ok(text.includes("wait (any)"));
    assert.ok(text.includes(`- scout (session ${fastId}, dispatchId ${dispatchId}) done`));
    assert.ok(text.includes(`- worker (session ${slowId}, dispatchId ${dispatchId}) running`));
    assert.ok(text.includes(`- reviewer (session ${reviewId}, dispatchId ${dispatchId}) running`));
    assert.ok(text.includes('bash {"command":"npm test"} (running for'));
    assert.ok(text.includes(`[output ${fastId} ${dispatchId}]\nScout findings`));
    assert.equal(sessions[1].abort.mock.callCount(), 0);

    // The unfinished run is still delivered later via follow-up or a subsequent wait.
    assert.equal(await h.emit(beforeSettle()), undefined);
    sessions[1].finish(
      assistant({ content: [{ type: "text", text: "Worker complete" }], usage: usage(3) }),
    );
    await expectFinished([slowId]);
    assertShape(await h.emit(beforeSettle()), {
      entries: [
        {
          details: {
            runs: [shape({ session: slowId, output: "Worker complete" })],
          },
        },
      ],
      continue: true,
    });
  });

  it("waits for the next result when repeating until='any' with the same sessions", async () => {
    fakeTimers();
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await advance(0);
    assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2);
    const ids = launched.details.runs.map((run) => run.session);
    const params = { action: "wait", sessions: ids, until: "any" };

    const firstWait = h.execute(CONTROL_TOOL, params);
    sessions[0].finish(assistant({ content: [{ type: "text", text: "First result" }] }));
    const first = await firstWait;
    assertShape(first.details.runs, [{ session: ids[0], status: "done", output: "First result" }]);
    assertPattern(first.content, [{ type: "text", text: containing("First result") }]);
    assert.deepEqual(first.usage, usage());

    const returned = mock.fn();
    const secondWait = h.execute(CONTROL_TOOL, params);
    void secondWait.then(returned);
    await advance(0);
    assert.equal(returned.mock.callCount(), 0);

    sessions[1].finish(
      assistant({ content: [{ type: "text", text: "Second result" }], usage: usage(2) }),
    );
    const second = await secondWait;
    assertShape(second.details.runs, [
      { session: ids[1], status: "done", output: "Second result" },
    ]);
    const text = second.content[0].type === "text" ? second.content[0].text : "";
    assert.ok(text.includes("Second result"));
    assert.ok(!text.includes("First result"));
    assert.deepEqual(second.usage, usage(2));

    const replay = await h.execute(CONTROL_TOOL, params);
    assertShape(replay.details.runs, [
      { session: ids[0], status: "done", output: "First result" },
      { session: ids[1], status: "done", output: "Second result" },
    ]);
    const replayText = replay.content[0].type === "text" ? replay.content[0].text : "";
    assert.ok(replayText.includes("First result"));
    assert.ok(replayText.includes("Second result"));
    assert.deepEqual(replay.usage, usage(0));
    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("includes undelivered finished runs when wait omits sessions", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "fast task", name: "fast" },
        { task: "slow task", name: "slow" },
      ],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const [fastId, slowId] = launched.details.runs.map((run) => run.session);

    sessions[0].finish(
      assistant({ content: [{ type: "text", text: "Fast finished while busy" }] }),
    );
    await expectFinished([fastId]);

    // until: "any" with no sessions immediately returns the undelivered finished run + slow's progress.
    const first = await h.execute(CONTROL_TOOL, { action: "wait", until: "any" });
    assertShape(first.details.runs, [
      { session: fastId, status: "done", output: "Fast finished while busy" },
    ]);
    assert.deepEqual(first.usage, usage());
    assert.ok(
      (first.content[0].type === "text" ? first.content[0].text : "").includes(
        `- slow (session ${slowId}, dispatchId ${launched.details.runs[1].dispatchId}) `,
      ),
    );

    // When slow also finishes while busy, default wait() drains it instead of reporting "No running subagents."
    sessions[1].finish(
      assistant({ content: [{ type: "text", text: "Slow finished while busy" }], usage: usage(2) }),
    );
    await expectFinished([slowId]);
    const second = await h.execute(CONTROL_TOOL, { action: "wait" });
    assertShape(second.details.runs, [
      { session: slowId, status: "done", output: "Slow finished while busy" },
    ]);
    assert.deepEqual(second.usage, usage(2));

    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("ignores until='any' when stopping multiple running sessions", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const ids = launched.details.runs.map((run) => run.session);

    sessions[1].abort.mock.mockImplementationOnce(async () => {});
    const stopping = h.execute(CONTROL_TOOL, { action: "stop", until: "any" });
    await waitFor(() => assert.equal(sessions[0].abort.mock.callCount(), 1));
    assert.equal(sessions[1].abort.mock.callCount(), 1);
    sessions[1].finish();
    const stopped = await stopping;
    assert.deepEqual(
      stopped.details.runs.map((run) => run.session),
      ids,
    );
    assert.equal(
      stopped.details.runs.every((run) => run.status === "aborted"),
      true,
    );
  });

  for (const row of [undefined, 5]) {
    it(`releases claims when waiting is interrupted without aborting background work, timeout=${JSON.stringify(row)}`, async () => {
      const timeout = row;
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "work" }] });
      const [{ session, dispatchId }] = launched.details.runs;
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      fakeTimers();
      const controller = new AbortController();
      const waiting = h.execute(CONTROL_TOOL, { action: "wait", timeout }, controller.signal);
      controller.abort();
      const result = await waiting;
      assert.deepEqual(result.details.runs, []);
      assertPattern(result.content, [
        {
          type: "text",
          text: containing(
            `wait (interrupted: Stopped waiting; 1 run(s) continue in the background)\n- work (session ${session}, dispatchId ${dispatchId}) running`,
          ),
        },
      ]);
      assert.equal(sessions[0].abort.mock.callCount(), 0);
      assert.equal(timerCount(), 0);
      sessions[0].finish(assistant());
      await advance(0);
      assert.equal(h.sendMessage.mock.callCount(), 1);
    });
  }

  it("keeps another wait on the same run claimed after one waiter cancels", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "shared" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const ids = launched.details.runs.map((run) => run.session);
    const controller = new AbortController();
    const cancelled = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids }, controller.signal);
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids });
    controller.abort();
    const interrupted = await cancelled;
    assert.deepEqual(interrupted.details.runs, []);
    assert.deepEqual(interrupted.usage, usage(0));
    assert.equal(sessions[0].abort.mock.callCount(), 0);
    sessions[0].finish(assistant());
    const result = await waiting;
    assertShape(result.details.runs, [{ session: ids[0], status: "done" }]);
    assert.deepEqual(result.usage, usage());
    assert.equal(h.sendMessage.mock.callCount(), 0);
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage,
      usage(0),
    );
    assert.deepEqual(interrupted.details.runs, []);
  });

  it("releases only the cancelled wait's target for follow-up delivery", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "cancelled wait" }, { task: "retained wait" }],
    });
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    const controller = new AbortController();
    const cancelled = h.execute(
      CONTROL_TOOL,
      { action: "wait", sessions: [ids[0]] },
      controller.signal,
    );
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[1]] });
    controller.abort();
    assert.deepEqual((await cancelled).usage, usage(0));
    for (const session of sessions) assert.equal(session.abort.mock.callCount(), 0);
    sessions[0].finish(assistant());
    await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
    assertShape(h.sendMessage.mock.calls[0].arguments[0].details, { runs: [{ session: ids[0] }] });
    sessions[1].finish(assistant({ usage: usage(2) }));
    const result = await waiting;
    assertShape(result.details.runs, [{ session: ids[1], status: "done" }]);
    assert.deepEqual(result.usage, usage(2));
    assert.equal(h.sendMessage.mock.callCount(), 1);
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage,
      usage(),
    );
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage,
      usage(0),
    );
  });

  it("deduplicates repeated session ids in waits and their usage", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "once" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const id = launched.details.runs[0].session;
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [id, id, id] });
    sessions[0].finish(assistant());
    const result = await waiting;
    assert.equal(result.details.runs.length, 1);
    assertShape(result.details.runs[0], { session: id, status: "done" });
    assert.deepEqual(result.usage, usage());
    const repeated = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id, id] });
    assert.equal(repeated.details.runs.length, 1);
    assert.deepEqual(repeated.usage, usage(0));
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("returns mixed finished and active targets in request order, with each unknown id named once", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }, { task: "third" }],
    });
    const [first, second, third] = launched.details.runs.map((run) => run.session);
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 3),
    );
    sessions[1].finish(assistant());
    await expectFinished([second]);
    const waiting = h.execute(CONTROL_TOOL, {
      action: "wait",
      sessions: [third, "missing", second, third, first, "missing"],
    });
    sessions[0].finish(assistant());
    await expectFinished([first]);
    sessions[2].finish(assistant());
    const result = await waiting;
    assert.deepEqual(
      result.details.runs.map((run) => run.session),
      [third, second, first],
    );
    const dispatchId = launched.details.runs[0].dispatchId;
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    assert.equal(
      text.split("\n\n")[0],
      [
        "wait",
        `- third (session ${third}, dispatchId ${dispatchId}) done`,
        "- session missing: no such session",
        `- second (session ${second}, dispatchId ${dispatchId}) done`,
        `- first (session ${first}, dispatchId ${dispatchId}) done`,
      ].join("\n"),
    );
    assert.equal(text.match(/session missing: no such session/g)?.length, 1);
    assert.deepEqual(result.structuredContent, {
      runs: [
        { dispatchId, session: third, name: "third", status: "done", output: "Task complete" },
        {
          session: "missing",
          error: "UNKNOWN_SESSION",
          message: 'Unknown subagent session "missing".',
        },
        { dispatchId, session: second, name: "second", status: "done", output: "Task complete" },
        { dispatchId, session: first, name: "first", status: "done", output: "Task complete" },
      ],
    });
    assert.equal(await h.emit(beforeSettle()), undefined);
    await h.emit({ type: "agent_settled", aborted: false });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("returns only published targets when a control wait enters already interrupted", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "live" }, { task: "published" }],
    });
    const [live, published] = launched.details.runs.map((run) => run.session);
    await waitFor(() =>
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2),
    );
    sessions[1].finish(assistant());
    await expectFinished([published]);
    const result = await h.execute(
      CONTROL_TOOL,
      { action: "wait", sessions: [live, published] },
      AbortSignal.abort(),
    );
    assert.deepEqual(
      result.details.runs.map((run) => run.session),
      [published],
    );
    assert.deepEqual(result.usage, usage());
    assert.equal(sessions[0].abort.mock.callCount(), 0);
    const complete = await h.execute(
      CONTROL_TOOL,
      { action: "wait", sessions: [published] },
      AbortSignal.abort(),
    );
    assertShape(complete.content, [{ type: "text", text: excluding("Stopped waiting") }]);
  });

  it("returns completed results once when a multi-run wait is interrupted", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "task A", name: "finished-A" },
        { task: "task B", name: "pending-B" },
      ],
    });
    await waitFor(() => assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 2));
    const ids = launched.details.runs.map((run) => run.session);
    const controller = new AbortController();
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids }, controller.signal);
    sessions[1].emit({
      type: "message_end",
      message: assistant({
        usage: usage(2),
        stopReason: "toolUse",
        content: [{ type: "text", text: "B progress" }],
      }),
    });
    sessions[0].finish(assistant({ content: [{ type: "text", text: "A result" }] }));
    await waitForState(async () => {
      const listed = await h.execute(CONTROL_TOOL, { action: "list", sessions: [ids[0]] });
      assertPattern(listed.content, [{ type: "text", text: containing("idle (last: done") }]);
    });
    assert.equal(h.sendMessage.mock.callCount(), 0);
    controller.abort();
    const interrupted = await waiting;
    const dispatchId = launched.details.runs[0].dispatchId;
    const text = interrupted.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    assert.ok(
      text.includes("wait (interrupted: Stopped waiting; 1 run(s) continue in the background)"),
    );
    assert.ok(text.includes(`- finished-A (session ${ids[0]}, dispatchId ${dispatchId}) done`));
    assert.ok(text.includes(`- pending-B (session ${ids[1]}, dispatchId ${dispatchId}) running`));
    assert.ok(text.includes(`[output ${ids[0]} ${dispatchId}]\nA result`));
    assert.ok(!text.includes(`[output ${ids[1]}`));
    assertShape(interrupted.details.runs, [
      { session: ids[0], status: "done", output: "A result" },
    ]);
    assert.deepEqual(interrupted.usage, usage());
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[0]] })).usage,
      usage(0),
    );
    assert.equal(sessions[1].abort.mock.callCount(), 0);
    sessions[1].finish(
      assistant({ usage: usage(3), content: [{ type: "text", text: "B result" }] }),
    );
    await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
    assertPattern(
      h.sendMessage.mock.calls.map((call) => call.arguments),
      containsItems([
        [
          shape({
            customType: RESULT_MESSAGE_TYPE,
            content: containing("B result"),
            details: {
              runs: [
                shape({
                  session: ids[1],
                  status: "done",
                  usage: shape(usage(5)),
                }),
              ],
            },
          }),
          { deliverAs: "followUp", triggerTurn: true },
        ],
      ]),
    );
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage,
      usage(5),
    );
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage,
      usage(0),
    );
    assert.equal(interrupted.details.runs.length, 1);
    assert.deepEqual(interrupted.usage, usage());
    assert.equal(h.sendMessage.mock.callCount(), 1);
  });

  it("lists scopes and stops all active sessions through the control tool", async () => {
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "work", name: "worker" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    assertPattern(listed.content, [
      {
        type: "text",
        text: matching(/worker: running.*openai\/unique.*medium.*2 tools/),
      },
    ]);
    const stopped = await h.execute(CONTROL_TOOL, { action: "stop" });
    assertShape(stopped.details.runs, [{ status: "aborted" }]);
    assert.equal(sessions[0].abort.mock.callCount(), 1);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("lists only the requested session ids", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }, { task: "third" }],
    });
    const waiting = waitForRuns(launched);
    await waitFor(() => assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 3));
    for (const session of sessions) session.finish(assistant());
    await waiting;
    const ids = launched.details.runs.map((run) => run.session);
    for (const requested of [[ids[1]], [ids[2], ids[0]]]) {
      const listed = await h.execute(CONTROL_TOOL, { action: "list", sessions: requested });
      const text = listed.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      assert.equal(text.split("\n").length, requested.length);
      for (const id of ids) assert.equal(text.includes(id), requested.includes(id));
    }
  });

  for (const row of [{ ids: undefined }, { ids: [] }]) {
    it(`returns an empty list for sessions=${row.ids}`, async () => {
      const { ids } = row;
      if (ids !== undefined) {
        h.branch.push(entry("saved", SESSION_ENTRY_TYPE, spec()));
        await h.emit({ type: "session_start", reason: "startup" });
      }
      const result = await h.execute(CONTROL_TOOL, { action: "list", sessions: ids });
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.content, [{ type: "text", text: "No subagent sessions." }]);
      assert.deepEqual(result.details.runs, []);
      assert.deepEqual(result.structuredContent, { sessions: [] });
      assert.equal(result.usage, undefined);
      assert.equal(h.sendMessage.mock.callCount(), 0);
    });
  }

  it("reports UNKNOWN_SESSION when every explicitly listed session id is unknown", async () => {
    h.branch.push(entry("saved", SESSION_ENTRY_TYPE, spec()));
    await h.emit({ type: "session_start", reason: "startup" });
    const result = await h.execute(CONTROL_TOOL, { action: "list", sessions: ["missing"] });
    assert.deepEqual(result, {
      isError: true,
      content: [{ type: "text", text: "- session missing: no such session" }],
      details: { runs: [] },
      structuredContent: {
        error: "UNKNOWN_SESSION",
        message: 'Unknown subagent session "missing".',
        sessions: [
          {
            session: "missing",
            error: "UNKNOWN_SESSION",
            message: 'Unknown subagent session "missing".',
          },
        ],
      },
    });
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  for (const row of [
    { ids: ["missing"], unknown: ["missing"] },
    { ids: ["missing-a", "missing-b", "missing-a"], unknown: ["missing-a", "missing-b"] },
  ]) {
    it(`reports no-run and unknown sessions in place for wait with ${row.ids}`, async () => {
      const { ids, unknown } = row;
      const saved = spec({ id: "never-ran" });
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "finish", name: "worker" }],
      });
      const [{ session: id, dispatchId }] = launched.details.runs;
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish(assistant());
      await expectFinished([id]);

      const result = await h.execute(CONTROL_TOOL, {
        action: "wait",
        sessions: [id, saved.id, ...ids],
      });
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: [
            "wait",
            `- worker (session ${id}, dispatchId ${dispatchId}) done`,
            `- scout (session never-ran): no run — Subagent session "never-ran" has no run. Start one with subagent.`,
            ...unknown.map((missing) => `- session ${missing}: no such session`),
            "",
            `[output ${id} ${dispatchId}]`,
            "Task complete",
          ].join("\n"),
        },
      ]);
      assertShape(result.details.runs, [{ session: id, status: "done" }]);
      assert.equal(result.details.runs.length, 1);
      assert.deepEqual(result.structuredContent, {
        runs: [
          { dispatchId, session: id, name: "worker", status: "done", output: "Task complete" },
          {
            session: "never-ran",
            error: "NO_RUN",
            message: 'Subagent session "never-ran" has no run. Start one with subagent.',
          },
          ...unknown.map((missing) => ({
            session: missing,
            error: "UNKNOWN_SESSION",
            message: `Unknown subagent session "${missing}".`,
          })),
        ],
      });
      assert.equal(sdk.createAgentSession.mock.callCount(), 1);
    });
  }

  it("stops a running session and includes the unknown-session entry once", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "work", name: "worker" }],
    });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const [{ session: id, dispatchId }] = launched.details.runs;

    const result = await h.execute(CONTROL_TOOL, {
      action: "stop",
      sessions: [id, "missing", "missing"],
    });
    const text = result.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    assert.equal(
      text,
      `stop\n- worker (session ${id}, dispatchId ${dispatchId}) aborted (no output)\n- session missing: no such session`,
    );
    assertShape(result.details.runs, [{ session: id, status: "aborted" }]);
    assert.equal(result.details.runs.length, 1);
    assert.deepEqual(result.structuredContent, {
      runs: [
        { dispatchId, session: id, name: "worker", status: "aborted" },
        {
          session: "missing",
          error: "UNKNOWN_SESSION",
          message: 'Unknown subagent session "missing".',
        },
      ],
    });
    assert.equal(sessions[0].abort.mock.callCount(), 1);
  });

  for (const row of [
    { winner: "abort", toolCount: 0, settleCount: 1 },
    { winner: "finish", toolCount: 1, settleCount: 0 },
  ]) {
    it(`delivers a stopped queued run exactly once when ${row.winner} wins`, async () => {
      const { winner, toolCount, settleCount } = row;
      await h.emit({ type: "session_start", reason: "startup" });
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: 5 }, (_, index) => ({ task: `worker ${index + 1}` })),
      });
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 4),
      );
      const id = launched.details.runs[4].session;
      const peek = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
      assertShape(peek.details.runs, [{ session: id, status: "queued" }]);

      const controller = new AbortController();
      if (winner === "finish") {
        // The registry refreshes the status synchronously after handing off the finished run.
        h.setStatus.mock.mockImplementationOnce(() => controller.abort());
      }
      const stopping = h.execute(
        CONTROL_TOOL,
        { action: "stop", sessions: [id] },
        controller.signal,
      );
      if (winner === "abort") controller.abort();
      const stopped = await stopping;
      assert.equal(controller.signal.aborted, true);

      await waitForState(async () => {
        const listed = await h.execute(CONTROL_TOOL, { action: "list", sessions: [id] });
        assertShape(listed.content, [{ type: "text", text: containing("idle (last: aborted") }]);
      });
      const draft = await h.emit(beforeSettle());
      await h.emit({ type: "agent_settled", aborted: false });

      function matchingRuns(message: unknown): unknown[] {
        if (typeof message !== "object" || message === null || !("details" in message)) return [];
        const { details } = message;
        if (
          typeof details !== "object" ||
          details === null ||
          !("runs" in details) ||
          !Array.isArray(details.runs)
        )
          return [];
        return details.runs.filter(
          (run: unknown) =>
            typeof run === "object" && run !== null && "session" in run && run.session === id,
        );
      }

      const entries: unknown[] =
        draft && typeof draft === "object" && "entries" in draft && Array.isArray(draft.entries)
          ? draft.entries
          : [];
      const toolRuns = matchingRuns(stopped);
      const settleRuns = entries.flatMap(matchingRuns);
      const followUpRuns = h.sendMessage.mock.calls.flatMap(({ arguments: [message] }) =>
        matchingRuns(message),
      );
      const delivered = [...toolRuns, ...settleRuns, ...followUpRuns];
      assert.equal(delivered.length, 1);
      assert.equal(toolRuns.length, toolCount);
      assert.equal(settleRuns.length, settleCount);
      assert.equal(followUpRuns.length, 0);
      assertShape(delivered, [{ status: "aborted" }]);
    });
  }

  for (const row of [false, true]) {
    it(`appends the unknown-session note after a wait timeout, finished report=${JSON.stringify(row)}`, async () => {
      const includeFinished = row;
      fakeTimers();
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "first", name: "finished" },
          { task: "second", name: "running" },
        ],
      });
      await advance(0);
      assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 2);
      const ids = launched.details.runs.map((run) => run.session);
      const dispatchId = launched.details.runs[0].dispatchId;
      sessions[0].finish(assistant());
      await advance(0);
      await expectFinished([ids[0]]);
      const waiting = h.execute(CONTROL_TOOL, {
        action: "wait",
        sessions: [...(includeFinished ? ids : [ids[1]]), "missing"],
        timeout: 5,
      });
      await advance(5000);
      const result = await waiting;
      const expectedLines = [
        "wait (timeout: Waited 5s; 1 run(s) are still running in the background)",
        ...(includeFinished
          ? [`- finished (session ${ids[0]}, dispatchId ${dispatchId}) done`]
          : []),
        `- running (session ${ids[1]}, dispatchId ${dispatchId}) running, for 5s`,
        "- session missing: no such session",
        "Continue independent work or end your turn for automatic delivery of the remaining results.",
        ...(includeFinished ? ["", `[output ${ids[0]} ${dispatchId}]`, "Task complete"] : []),
      ];
      const text = result.content[0].type === "text" ? result.content[0].text : "";
      assert.equal(text, expectedLines.join("\n"));
      assertShape(
        result.details.runs,
        includeFinished ? [{ session: ids[0], status: "done" }] : [],
      );
      assert.equal(result.details.runs.length, includeFinished ? 1 : 0);
      assertShape(
        (await h.execute(CONTROL_TOOL, { action: "peek", sessions: [ids[1]] })).details.runs,
        [{ session: ids[1], status: "running" }],
      );
      assert.equal(sessions[1].abort.mock.callCount(), 0);
    });
  }

  for (const row of [
    {
      action: "wait" as const,
      sessions: undefined,
      isError: undefined,
      text: "No running subagents.",
      structured: { runs: [] },
    },
    {
      action: "stop" as const,
      sessions: undefined,
      isError: undefined,
      text: "No running subagents.",
      structured: { runs: [] },
    },
    {
      action: "wait" as const,
      sessions: ["never-ran"],
      isError: true,
      text: 'wait\n- scout (session never-ran): no run — Subagent session "never-ran" has no run. Start one with subagent.',
      structured: {
        error: "NO_RUN",
        message: 'Subagent session "never-ran" has no run. Start one with subagent.',
        runs: [
          {
            session: "never-ran",
            error: "NO_RUN",
            message: 'Subagent session "never-ran" has no run. Start one with subagent.',
          },
        ],
      },
    },
    {
      action: "stop" as const,
      sessions: ["never-ran"],
      isError: true,
      text: 'stop\n- scout (session never-ran): no run — Subagent session "never-ran" has no run. Start one with subagent.',
      structured: {
        error: "NO_RUN",
        message: 'Subagent session "never-ran" has no run. Start one with subagent.',
        runs: [
          {
            session: "never-ran",
            error: "NO_RUN",
            message: 'Subagent session "never-ran" has no run. Start one with subagent.',
          },
        ],
      },
    },
    {
      action: "wait" as const,
      sessions: ["never-ran", "missing-a", "missing-b"],
      isError: true,
      text: [
        "wait",
        '- scout (session never-ran): no run — Subagent session "never-ran" has no run. Start one with subagent.',
        "- session missing-a: no such session",
        "- session missing-b: no such session",
      ].join("\n"),
      structured: {
        error: "BATCH_FAILED",
        message:
          'Subagent session "never-ran" has no run. Start one with subagent. Unknown subagent session "missing-a". Unknown subagent session "missing-b".',
        runs: [
          {
            session: "never-ran",
            error: "NO_RUN",
            message: 'Subagent session "never-ran" has no run. Start one with subagent.',
          },
          {
            session: "missing-a",
            error: "UNKNOWN_SESSION",
            message: 'Unknown subagent session "missing-a".',
          },
          {
            session: "missing-b",
            error: "UNKNOWN_SESSION",
            message: 'Unknown subagent session "missing-b".',
          },
        ],
      },
    },
    {
      action: "stop" as const,
      sessions: ["missing-a", "missing-b"],
      isError: true,
      text: "stop\n- session missing-a: no such session\n- session missing-b: no such session",
      structured: {
        error: "BATCH_FAILED",
        message: 'Unknown subagent session "missing-a". Unknown subagent session "missing-b".',
        runs: [
          {
            session: "missing-a",
            error: "UNKNOWN_SESSION",
            message: 'Unknown subagent session "missing-a".',
          },
          {
            session: "missing-b",
            error: "UNKNOWN_SESSION",
            message: 'Unknown subagent session "missing-b".',
          },
        ],
      },
    },
  ]) {
    it(`handles empty or unmatched targets for ${row.action} with sessions=${row.sessions}`, async () => {
      const { action, sessions: ids, isError, text, structured } = row;
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, spec({ id: "never-ran" })));
      await h.emit({ type: "session_start", reason: "startup" });
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "already finished" }] });
      const waiting = waitForRuns(launched);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish(assistant());
      await waiting;
      const result = await h.execute(CONTROL_TOOL, { action, sessions: ids });
      assert.equal(result.isError, isError);
      assert.deepEqual(result.content, [{ type: "text", text }]);
      assert.deepEqual(result.details.runs, []);
      assert.deepEqual(result.structuredContent, structured);
      assert.equal(result.usage, undefined);
      assert.equal(h.sendMessage.mock.callCount(), 0);
    });
  }

  describe("peek control tool", () => {
    const startedAtMs = 1_700_000_000_000;

    beforeEach(() => {
      clock = mock.method(Date, "now", () => startedAtMs);
    });

    it("distinguishes a restored idle session from an unknown id without opening it", async () => {
      const saved = spec({
        id: "restored",
        name: "saved worker",
        file: "/sessions/restored.jsonl",
      });
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      const result = await h.execute(CONTROL_TOOL, {
        action: "peek",
        sessions: [saved.id, "missing"],
      });
      const text = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      assert.ok(text.includes("saved worker (session restored): idle"));
      assert.ok(text.includes("session missing: no such session"));
      assert.ok(!text.includes("session restored: no such session"));
      assert.deepEqual(result.details.runs, []);
      assert.equal(result.usage, undefined);
      assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    });

    it("defaults to active sessions and reports requested finished and unknown sessions in order", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "inspect", name: "alpha" },
          { task: "review", name: "beta" },
          { task: "finish", name: "finished" },
        ],
      });
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 3),
      );
      const ids = launched.details.runs.map((run) => run.session);
      const dispatchId = launched.details.runs[0].dispatchId;
      sessions[2].finish(assistant());
      await expectFinished([ids[2]]);

      const result = await h.execute(CONTROL_TOOL, { action: "peek" });
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: `### alpha (session ${ids[0]}, dispatchId ${dispatchId}): running, for 0s\n\nTask: inspect\n\n---\n\n### beta (session ${ids[1]}, dispatchId ${dispatchId}): running, for 0s\n\nTask: review`,
        },
      ]);
      assertShape(result.details.runs, [
        { session: ids[0], status: "running" },
        { session: ids[1], status: "running" },
      ]);
      assert.equal(result.usage, undefined);

      const selected = await h.execute(CONTROL_TOOL, {
        action: "peek",
        sessions: [ids[1], ids[2], "missing"],
      });
      assert.deepEqual(selected.content, [
        {
          type: "text",
          text: [
            `### beta (session ${ids[1]}, dispatchId ${dispatchId}): running, for 0s\n\nTask: review`,
            `### finished (session ${ids[2]}, dispatchId ${dispatchId}): done\n\nFinished. Its result arrives as a follow-up message, or subagent_control wait returns it.`,
            "### session missing: no such session",
          ].join("\n\n---\n\n"),
        },
      ]);
      assertShape(selected.details.runs, [{ session: ids[1], status: "running" }]);
      assert.equal(selected.usage, undefined);
    });

    for (const row of [{ sessions: undefined }, { sessions: [] }]) {
      it(`returns no runs for empty targets ${row.sessions}`, async () => {
        const { sessions: ids } = row;
        if (ids !== undefined) {
          await h.execute(SUBAGENT_TOOL, { runs: [{ task: "still active" }] });
          await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        }
        assert.deepEqual(await h.execute(CONTROL_TOOL, { action: "peek", sessions: ids }), {
          content: [{ type: "text", text: "No running subagents." }],
          details: { runs: [] },
          structuredContent: { runs: [] },
        });
      });
    }

    it("reports a queued run without a duration or activity and does not open it", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: 5 }, (_, index) => ({
          task: `task-${index}`,
          name: `worker-${index}`,
        })),
      });
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 4),
      );
      const { session: id, dispatchId } = launched.details.runs[4];
      const result = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: `### worker-4 (session ${id}, dispatchId ${dispatchId}): queued\n\nTask: task-4\n\nWaiting for a free slot; at most 4 runs work at once.`,
        },
      ]);
      assertShape(result.details.runs, [{ session: id, status: "queued", items: [] }]);
      assert.equal(result.details.runs[0].startedAt, undefined);
      assert.equal(sdk.createAgentSession.mock.callCount(), 4);
    });

    it("normalizes and truncates task, speech and tool arguments to 300-character previews", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: `  ${"t".repeat(301)}\n tail`, name: "worker" }],
      });
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const [{ session, dispatchId }] = launched.details.runs;
      const args = { command: "c".repeat(301) };
      sessions[0].emit({
        type: "message_end",
        message: assistant({
          content: [
            { type: "text", text: `  ${"s".repeat(301)}\n tail` },
            { type: "toolCall", id: "call", name: "bash", arguments: args },
          ],
        }),
      });
      const result = await h.execute(CONTROL_TOOL, { action: "peek" });
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: [
            `### worker (session ${session}, dispatchId ${dispatchId}): running, for 0s, 1 turn`,
            "",
            `Task: ${"t".repeat(300)}...`,
            "",
            "Recent activity (last 2 of 2, oldest first):",
            `- said: ${"s".repeat(300)}...`,
            `- bash ${JSON.stringify(args).slice(0, 300)}...: not started`,
          ].join("\n"),
        },
      ]);
    });

    for (const row of [false, true]) {
      it(`preserves follow-up delivery and later wait usage, parent busy=${JSON.stringify(row)}`, async () => {
        const busy = row;
        if (busy) await h.emit({ type: "agent_start" });
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "work", name: "worker" }],
        });
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        const id = launched.details.runs[0].session;
        sessions[0].emit({
          type: "message_end",
          message: assistant({ usage: usage(2), content: [{ type: "text", text: "Working" }] }),
        });
        const peek = await h.execute(CONTROL_TOOL, { action: "peek" });
        assert.equal(peek.usage, undefined);
        assert.equal(sessions[0].abort.mock.callCount(), 0);
        assert.equal(h.sendMessage.mock.callCount(), 0);

        sessions[0].finish(assistant({ usage: usage(3) }));
        await expectFinished([id]);
        const finishedPeek = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
        assert.deepEqual(finishedPeek.details.runs, []);
        assert.equal(finishedPeek.usage, undefined);
        if (busy) {
          assert.equal(h.sendMessage.mock.callCount(), 0);
          await h.emit({ type: "agent_settled", aborted: false });
        }
        assertPattern(
          h.sendMessage.mock.calls.map((call) => call.arguments),
          [
            [
              shape({
                details: { runs: [shape({ session: id, status: "done" })] },
              }),
              { deliverAs: "followUp", triggerTurn: true },
            ],
          ],
        );
        assertShape(peek.details.runs, [
          { session: id, status: "running", output: "Working", usage: usage(2) },
        ]);
        const waited = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
        assertShape(waited.details.runs, [
          { session: id, status: "done", output: "Task complete" },
        ]);
        assert.deepEqual(waited.usage, usage(5));
        assert.deepEqual(
          (await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] })).usage,
          usage(0),
        );
        assert.equal(h.sendMessage.mock.callCount(), 1);
      });
    }

    describe("running reports", () => {
      let id: string;
      let dispatchId: string | undefined;

      beforeEach(async () => {
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "Inspect progress", name: "worker" }],
        });
        id = launched.details.runs[0].session;
        dispatchId = launched.details.runs[0].dispatchId;
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      });

      for (const row of [
        [1499, "1s"],
        [1500, "2s"],
        [59499, "59s"],
        [59500, "1m0s"],
        [61000, "1m1s"],
        [3599499, "59m59s"],
        [3599500, "1h0m"],
        [3661000, "1h1m"],
      ] as const) {
        it(`formats ${row[0]} elapsed milliseconds as ${row[1]} and omits zero usage`, async () => {
          const [elapsedMs, duration] = row;
          clock.mock.mockImplementation(() => startedAtMs + elapsedMs);
          sessions[0].emit({ type: "agent_start" });
          const result = await h.execute(CONTROL_TOOL, { action: "peek" });
          assert.deepEqual(result.content, [
            {
              type: "text",
              text: `### worker (session ${id}, dispatchId ${dispatchId}): running, for ${duration}\n\nTask: Inspect progress`,
            },
          ]);
        });
      }

      for (const row of [
        [14_999, ""],
        [15_000, ", quiet for 15s"],
      ] as const) {
        it(`applies the quiet threshold from the start without session events after ${JSON.stringify(row)} ms`, async () => {
          const [elapsedMs, quiet] = row;
          clock.mock.mockImplementation(() => startedAtMs + elapsedMs);
          const result = await h.execute(CONTROL_TOOL, { action: "peek" });
          assert.deepEqual(result.content, [
            {
              type: "text",
              text: `### worker (session ${id}, dispatchId ${dispatchId}): running, for 15s${quiet}\n\nTask: Inspect progress`,
            },
          ]);
          assertShape(result.details.runs, [
            { session: id, status: "running", startedAt: startedAtMs, items: [] },
          ]);
        });
      }

      for (const row of [
        { turns: 1, label: "1 turn" },
        { turns: 2, label: "2 turns" },
      ]) {
        it(`reports ${row.label} and formatted context`, async () => {
          const { turns, label } = row;
          clock.mock.mockImplementation(() => startedAtMs + 65000);
          for (let turn = 0; turn < turns; turn++) {
            sessions[0].endTurn(assistant({ usage: { ...usage(), totalTokens: 1500 } }));
          }
          const result = await h.execute(CONTROL_TOOL, { action: "peek" });
          assertPattern(result.content, [
            {
              type: "text",
              text: containing(`running, for 1m5s, ${label}, context 1.5k tokens\n`),
            },
          ]);
        });
      }

      it("reports context tokens when the provider omits the total", async () => {
        sessions[0].endTurn(
          assistant({
            api: "openai-responses",
            usage: { ...usage(0), input: 30, output: 5 },
          }),
        );
        const result = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
        assertShape(result.details.runs, [{ session: id, status: "running" }]);
        assertPattern(result.content, [{ type: "text", text: containing("context 35 tokens") }]);
      });

      it("reports each tool call state by id with duration and indented output", async () => {
        const calls = ["waiting", "running", "done", "failed"].map((id) => ({
          type: "toolCall" as const,
          id,
          name: "bash",
          arguments: { command: id },
        }));
        sessions[0].emit({
          type: "message_end",
          message: assistant({
            content: [{ type: "text", text: "Inspecting\n the code" }, ...calls],
          }),
        });
        clock.mock.mockImplementation(() => startedAtMs + 1000);
        for (const call of calls.slice(1)) {
          sessions[0].emit({
            type: "tool_execution_start",
            toolCallId: call.id,
            toolName: call.name,
            args: call.arguments,
          });
        }
        sessions[0].emit({
          type: "tool_execution_update",
          toolCallId: "running",
          toolName: "bash",
          args: { command: "running" },
          partialResult: {
            content: [{ type: "text", text: "still working\nnext line" }],
            details: {},
          },
        });
        clock.mock.mockImplementation(() => startedAtMs + 3500);
        sessions[0].emit({
          type: "tool_execution_end",
          toolCallId: "done",
          toolName: "bash",
          isError: false,
          result: { content: [], details: {} },
        });
        clock.mock.mockImplementation(() => startedAtMs + 5000);
        sessions[0].emit({
          type: "tool_execution_end",
          toolCallId: "failed",
          toolName: "bash",
          isError: true,
          result: { content: [{ type: "text", text: "Error detail" }], details: {} },
        });
        clock.mock.mockImplementation(() => startedAtMs + 6000);
        const result = await h.execute(CONTROL_TOOL, { action: "peek" });
        assert.deepEqual(result.content, [
          {
            type: "text",
            text: [
              `### worker (session ${id}, dispatchId ${dispatchId}): running, for 6s, 1 turn, context 100 tokens`,
              "",
              "Task: Inspect progress",
              "",
              "Recent activity (last 5 of 5, oldest first):",
              "- said: Inspecting the code",
              '- bash {"command":"waiting"}: not started',
              '- bash {"command":"running"}: running for 5s',
              "    still working",
              "    next line",
              '- bash {"command":"done"}: done in 3s',
              '- bash {"command":"failed"}: failed in 4s',
              "    Error detail",
            ].join("\n"),
          },
        ]);
      });

      for (const row of [
        { prefix: "", marker: "", isError: false },
        { prefix: "discarded\n", marker: "...", isError: false },
        { prefix: "discarded\n", marker: "...", isError: true },
      ]) {
        it(`shows full running output and a 300-code-point finished tail, prefix=${row.prefix}, isError=${row.isError}`, async () => {
          const { prefix, marker, isError } = row;
          const suffix = `${"😀".repeat(298)}\n終`;
          const output = prefix + suffix;
          const result = { content: [{ type: "text", text: output }], details: {} };
          sessions[0].emit({
            type: "message_end",
            message: assistant({
              content: [{ type: "toolCall", id: "call", name: "bash", arguments: {} }],
            }),
          });
          sessions[0].emit({
            type: "tool_execution_start",
            toolCallId: "call",
            toolName: "bash",
            args: {},
          });
          sessions[0].emit({
            type: "tool_execution_update",
            toolCallId: "call",
            toolName: "bash",
            args: {},
            partialResult: result,
          });
          const running = await h.execute(CONTROL_TOOL, { action: "peek" });
          assertPattern(running.content, [
            {
              type: "text",
              text: containing(
                `- bash {}: running for 0s\n    ${output.replaceAll("\n", "\n    ")}`,
              ),
            },
          ]);
          sessions[0].emit({
            type: "tool_execution_end",
            toolCallId: "call",
            toolName: "bash",
            result,
            isError,
          });
          const finished = await h.execute(CONTROL_TOOL, { action: "peek" });
          assert.deepEqual(finished.content, [
            {
              type: "text",
              text: [
                `### worker (session ${id}, dispatchId ${dispatchId}): running, for 0s, 1 turn, context 100 tokens`,
                "",
                "Task: Inspect progress",
                "",
                "Recent activity (last 1 of 1, oldest first):",
                `- bash {}: ${isError ? "failed" : "done"} in 0s`,
                `    ${marker}${"😀".repeat(298)}`,
                "    終",
              ].join("\n"),
            },
          ]);
        });
      }

      for (const row of [
        { limit: undefined, count: 10 },
        { limit: 3, count: 3 },
        { limit: 50, count: 12 },
      ]) {
        it(`reports the last ${row.count} activities oldest first for limit=${row.limit} without trimming details`, async () => {
          const { limit, count } = row;
          sessions[0].emit({
            type: "message_end",
            message: assistant({
              content: Array.from({ length: 12 }, (_, index) => ({
                type: "text",
                text: `entry-${index}`,
              })),
            }),
          });
          const result = await h.execute(CONTROL_TOOL, { action: "peek", limit });
          const text = result.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          assert.ok(text.includes(`Recent activity (last ${count} of 12, oldest first):`));
          assert.deepEqual(
            text.split("\n").filter((line) => line.startsWith("- said:")),
            Array.from({ length: count }, (_, index) => `- said: entry-${12 - count + index}`),
          );
          assert.equal(result.details.runs[0].items.length, 12);
        });
      }
    });
  });

  for (const row of [
    { message: undefined, preview: undefined },
    { message: "  Focus\nonly\ton API\r\n ", preview: "Focus only on API" },
    { message: "x".repeat(120), preview: "x".repeat(120) },
    { message: "x".repeat(121), preview: `${"x".repeat(120)}...` },
  ]) {
    it(`renders the steering message preview: ${row.preview}`, () => {
      const { message, preview } = row;
      const render = h.tools.get(CONTROL_TOOL)?.renderCall;
      if (!render) throw new Error("Missing control call renderer");
      const fg = mock.method(h.ctx.ui.theme, "fg");
      const card = render(
        { action: "steer", sessions: ["session-1"], message },
        h.ctx.ui.theme,
        stub<Parameters<typeof render>[2]>({ ...hints }),
      );
      const lines = card.render(200).map((line) => stripVTControlCharacters(line).trimEnd());
      assert.deepEqual(lines, [
        "subagent steer session-1",
        ...(preview === undefined ? [] : [`  ${preview}`]),
      ]);
      if (preview !== undefined)
        assertPattern(
          fg.mock.calls.map((call) => call.arguments),
          containsItems([["dim", preview]]),
        );
    });
  }

  describe("steering control tool", () => {
    let runs: RunRecord[];

    beforeEach(async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "inspect", name: "alpha" },
          { task: "review", name: "beta" },
          { task: "already finished", name: "finished" },
        ],
      });
      runs = launched.details.runs;
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 3),
      );
      sessions[2].finish(assistant());
      await expectFinished([runs[2].session]);
    });

    it("steers all active sessions by default and reports their names and delivery timing", async () => {
      const message = "Focus on API changes\nKeep existing work";
      const result = await h.execute(CONTROL_TOOL, { action: "steer", message });
      for (const session of sessions.slice(0, 2)) {
        assert.deepEqual(
          session.steer.mock.calls.map((call) => call.arguments),
          [
            [
              message,
              undefined,
              {
                source: "extension",
              },
            ],
          ],
        );
      }
      assert.equal(sessions[2].steer.mock.callCount(), 0);
      assert.deepEqual(result, {
        content: [
          {
            type: "text",
            text: `Steered alpha (session ${runs[0].session}), beta (session ${runs[1].session}). Each gets the message after its current tool calls, before its next model request.`,
          },
        ],
        details: { runs: [] },
        structuredContent: { steered: [runs[0].session, runs[1].session] },
      });
    });

    it("steers only the explicitly selected session", async () => {
      await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[1].session],
        message: "Check the API",
      });
      assert.deepEqual(
        sessions[1].steer.mock.calls.map((call) => call.arguments),
        [
          [
            "Check the API",
            undefined,
            {
              source: "extension",
            },
          ],
        ],
      );
      for (const index of [0, 2]) assert.equal(sessions[index].steer.mock.callCount(), 0);
    });

    it("starts every delivery before awaiting a slow input hook", async () => {
      let release!: () => void;
      const input = new Promise<void>((resolve) => {
        release = resolve;
      });
      sessions[0].steer.mock.mockImplementationOnce(async () => {
        await input;
        return "queued";
      });
      const sending = h.execute(CONTROL_TOOL, { action: "steer", message: "Check both" });
      try {
        sessions[1].finish();
        await expectFinished([runs[1].session]);
      } finally {
        release();
      }
      const result = await sending;
      assert.deepEqual(
        sessions[1].steer.mock.calls.map((call) => call.arguments),
        [
          [
            "Check both",
            undefined,
            {
              source: "extension",
            },
          ],
        ],
      );
      assert.ok(JSON.stringify(result.content).includes(`beta (session ${runs[1].session})`));
    });

    it("rejects all steering targets when any session is unknown", async () => {
      const result = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[0].session, runs[2].session, "missing-id"],
        message: "Check the API",
      });
      assert.deepEqual(result, {
        isError: true,
        content: [{ type: "text", text: 'Unknown subagent session "missing-id".' }],
        details: { runs: [] },
        structuredContent: {
          error: "UNKNOWN_SESSION",
          session: "missing-id",
          message: 'Unknown subagent session "missing-id".',
        },
      });
      for (const session of sessions) assert.equal(session.steer.mock.callCount(), 0);
    });

    it("steers the running target and reports the finished target as missed", async () => {
      const running = runs[0].session;
      const finished = runs[2].session;
      const message = "Check the API";
      const result = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [running, finished],
        message,
      });

      assert.deepEqual(
        sessions[0].steer.mock.calls.map((call) => call.arguments),
        [
          [
            message,
            undefined,
            {
              source: "extension",
            },
          ],
        ],
      );
      assert.equal(sessions[1].steer.mock.callCount(), 0);
      assert.equal(sessions[2].steer.mock.callCount(), 0);
      const [steered, missed] = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .split("\n\n");
      assert.ok(steered.includes(`Steered alpha (session ${running})`));
      assert.ok(!steered.includes(finished));
      assert.ok(missed.includes(`finished (session ${finished})`));
      assert.ok(!missed.includes(running));
      assert.deepEqual(result.structuredContent, {
        steered: [running],
        skipped: [finished],
      });
    });

    it("isolates an input hook failure in failures without losing steered or skipped siblings", async () => {
      sessions[1].steer.mock.mockImplementationOnce(async () =>
        Promise.reject(new Error("Hook rejected input")),
      );
      const partial = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[0].session, runs[1].session, runs[2].session, runs[0].session],
        message: "Check everything",
      });
      assert.equal(partial.isError, undefined);
      assert.deepEqual(partial.structuredContent, {
        steered: [runs[0].session],
        skipped: [runs[2].session],
        failures: [
          {
            session: runs[1].session,
            error: "STEER_FAILED",
            message: "Hook rejected input",
          },
        ],
      });
      const partialText = partial.content[0].type === "text" ? partial.content[0].text : "";
      assert.ok(partialText.includes(`Steered alpha (session ${runs[0].session}).`));
      assert.ok(
        partialText.includes(
          `Did not get the message (already finished or stopping): finished (session ${runs[2].session})`,
        ),
      );
      assert.ok(
        partialText.includes(
          `Delivery could not be confirmed: beta (session ${runs[1].session}): Hook rejected input.`,
        ),
      );

      sessions[1].steer.mock.mockImplementationOnce(async () =>
        Promise.reject(new Error("Hook rejected again")),
      );
      const allFailed = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[1].session, runs[2].session],
        message: "Retry failed target",
      });
      assert.equal(allFailed.isError, true);
      assertPattern(allFailed.structuredContent, {
        error: "STEER_FAILED",
        message: containing("Steering delivery failed and could not be confirmed"),
        skipped: [runs[2].session],
        failures: [
          {
            session: runs[1].session,
            error: "STEER_FAILED",
            message: "Hook rejected again",
          },
        ],
      });
    });

    for (const row of [undefined, "", " \t\r\n "]) {
      it(`rejects an empty steering message ${JSON.stringify(row)}`, async () => {
        const message = row;
        const result = await h.execute(CONTROL_TOOL, { action: "steer", message });
        assert.deepEqual(result, {
          isError: true,
          content: [{ type: "text", text: "steer needs a message." }],
          details: { runs: [] },
          structuredContent: {
            error: "INVALID_ARGUMENTS",
            message: "steer needs a message.",
          },
        });
        for (const session of sessions) assert.equal(session.steer.mock.callCount(), 0);
      });
    }

    for (const row of [{ sessions: undefined }, { sessions: [] }]) {
      it(`rejects steering without targets, sessions=${row.sessions}`, async () => {
        const { sessions: ids } = row;
        if (ids === undefined) await h.execute(CONTROL_TOOL, { action: "stop" });
        const result = await h.execute(CONTROL_TOOL, {
          action: "steer",
          sessions: ids,
          message: "Check the API",
        });
        assert.deepEqual(result, {
          isError: true,
          content: [{ type: "text", text: "No running subagents." }],
          details: { runs: [] },
          structuredContent: {
            error: "NO_RUNNING_SUBAGENTS",
            message: "No running subagents.",
          },
        });
        for (const session of sessions) assert.equal(session.steer.mock.callCount(), 0);
      });
    }
  });

  it("delivers steering in order across session opening", async () => {
    let openSession!: () => void;
    const opening = new Promise<void>((resolve) => {
      openSession = resolve;
    });
    let resumeFirstInput!: () => void;
    const firstInput = new Promise<void>((resolve) => {
      resumeFirstInput = resolve;
    });
    const input = mock.fn(async (message: string) => {
      if (message === "first") await firstInput;
    });
    const received: string[] = [];
    const create = sdk.createAgentSession;
    sdk.createAgentSession.mock.mockImplementationOnce(async (options) => {
      await opening;
      const result = await create(options);
      result.session.steer.mock.mockImplementation(async (message) => {
        await input(message);
        received.push(message);
        return "queued";
      });
      return result;
    });

    try {
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "opening" }] });
      const ids = [launched.details.runs[0].session];
      const steer = (message: string) =>
        h.execute(CONTROL_TOOL, { action: "steer", sessions: ids, message });
      await steer("first");
      await steer("second");

      openSession();
      await waitFor(() =>
        assertPattern(
          input.mock.calls.map((call) => call.arguments),
          containsItems([["first"]]),
        ),
      );
      const third = steer("third");
      resumeFirstInput();
      await third;
      await waitFor(() => assert.equal(received.length, 3));
      assert.deepEqual(received, ["first", "second", "third"]);
    } finally {
      openSession();
      resumeFirstInput();
    }
  });

  it("restores the latest session specs on the current branch and replaces the old branch", async () => {
    const old = spec({ name: "old scope", file: "/sessions/saved-id.jsonl" });
    const latest = { ...old, name: "latest scope", tools: ["grep"] };
    h.branch.push(
      entry("1", SESSION_ENTRY_TYPE, old),
      entry("2", "unrelated", spec({ id: "ignored" })),
      entry("3", SESSION_ENTRY_TYPE, latest),
    );
    await h.emit({ type: "session_start", reason: "startup" });
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    assertPattern(listed.content, [{ type: "text", text: containing("latest scope") }]);
    assert.doesNotMatch(JSON.stringify(listed.content), /old scope|ignored/);
    assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    const resumed = await h.execute(SUBAGENT_TOOL, { runs: [{ session: old.id, task: "resume" }] });
    const waiting = waitForRuns(resumed);
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assertPattern(
      sdk.SessionManager.open.mock.calls.map((call) => call.arguments),
      containsItems([[old.file]]),
    );
    assertPattern(
      sdk.createAgentSession.mock.calls.map((call) => call.arguments),
      containsItems([[shape({ tools: ["grep", "mcp__"], thinkingLevel: "low" })]]),
    );
    assertPattern(
      h.appendEntry.mock.calls.map((call) => call.arguments),
      [[SESSION_ENTRY_TYPE, shape({ ...latest, runtime: matching(/^[a-f0-9]{64}$/) })]],
    );
    sessions[0].finish(assistant());
    await waiting;
    h.branch.length = 0;
    await h.emit({ type: "session_start", reason: "fork" });
    assert.equal(sessions[0].dispose.mock.callCount(), 1);
    assert.deepEqual((await h.execute(CONTROL_TOOL, { action: "list" })).content, [
      { type: "text", text: "No subagent sessions." },
    ]);
  });

  for (const row of ["tui", "rpc", "print", "json"] as const) {
    it(`restores valid branch entries and reports the invalid entry in ${JSON.stringify(row)} mode`, async () => {
      const mode = row;
      h = harness(mode);
      const historical = spec({ name: "old scope" });
      const latest = {
        ...spec({ name: "latest scope", thinking: "high", tools: ["read", "grep"] }),
        archived: true,
      };
      const second = { id: "second-id", name: "second scope", cwd: h.ctx.cwd, tools: ["grep"] };
      const branch = [
        entry("history", SESSION_ENTRY_TYPE, historical),
        entry("update", SESSION_ENTRY_TYPE, latest),
        entry("invalid-\u001b[31mentry\u001b[0m\u202e\nnext", SESSION_ENTRY_TYPE, {
          ...latest,
          thinking: "bogus",
        }),
        entry("second-invalid", SESSION_ENTRY_TYPE, { ...latest, name: 42 }),
        entry("second-valid", SESSION_ENTRY_TYPE, second),
        entry("unrelated-entry", "unrelated", { thinking: "bogus" }),
      ];
      h.branch.push(
        ...branch.map((item, index) => ({ ...item, parentId: branch[index - 1]?.id ?? null })),
      );

      const stdout = mock.method(process.stdout, "write", () => true);
      const stderr = mock.method(process.stderr, "write", () => true);
      try {
        await h.emit({ type: "session_start", reason: "startup" });
        const warning =
          /^Skipped invalid subagent session records:\ninvalid-entry next: data\/thinking [^\n]+\nsecond-invalid: data\/name [^\n]+$/;
        if (mode === "tui") {
          const visible = h
            .renderUI(200)
            .split("\n")
            .map((line) => line.trim())
            .join("\n");
          assert.match(visible, warning);
        } else if (mode === "rpc") {
          assertPattern(
            h.notify.mock.calls.map((call) => call.arguments),
            [[matching(warning), "warning"]],
          );
        } else {
          const output = stderr.mock.calls
            .map((call) => call.arguments)
            .map(([chunk]) => String(chunk))
            .join("");
          assert.match(output.trimEnd(), warning);
        }
        if (mode !== "tui") assert.equal(h.setWidget.mock.callCount(), 0);
        if (mode !== "rpc") assert.equal(h.notify.mock.callCount(), 0);
        if (mode === "tui" || mode === "rpc") assert.equal(stderr.mock.callCount(), 0);
        assert.equal(stdout.mock.callCount(), 0);
      } finally {
        stdout.mock.restore();
        stderr.mock.restore();
      }

      const listed = await h.execute(CONTROL_TOOL, { action: "list" });
      const lines = listed.content.flatMap((part) =>
        part.type === "text" ? part.text.split("\n") : [],
      );
      assertPattern(
        lines,
        containsItems([
          matching(/saved-id latest scope:.*openai\/unique.*\bhigh\b.*2 tools/),
          containing("second-id second scope: idle [1 tools]"),
        ]),
      );
      assert.equal(lines.length, 2);

      const task = "continue the oldest saved shape";
      const continued = await h.execute(SUBAGENT_TOOL, { runs: [{ session: second.id, task }] });
      const waiting = waitForRuns(continued);
      await waitFor(() =>
        assertPattern(
          sessions[0]?.prompt.mock.calls.map((call) => call.arguments),
          containsItems([[task, present]]),
        ),
      );
      assertPattern(
        sdk.createAgentSession.mock.calls.map((call) => call.arguments),
        containsItems([[shape({ cwd: second.cwd, tools: ["grep", "mcp__"] })]]),
      );
      sessions[0].finish(assistant());
      assertShape((await waiting).details.runs, [{ session: second.id, status: "done" }]);
    });
  }

  for (const row of [
    { type: "session_start", reason: "resume" },
    { type: "session_tree", oldLeafId: "missing-entry", newLeafId: "valid" },
  ] as const) {
    it(`keeps tree warnings visible after the chat redraw and clears them on a clean ${row.type}`, async () => {
      const cleanRestore = row;
      const saved = spec();
      h.branch.push(
        entry("valid", SESSION_ENTRY_TYPE, saved),
        { ...entry("null-entry", SESSION_ENTRY_TYPE, null), parentId: "valid" },
        { ...entry("missing-entry", SESSION_ENTRY_TYPE), parentId: "null-entry" },
      );
      await h.emit({ type: "session_tree", oldLeafId: null, newLeafId: "missing-entry" });
      // Pi clears the chat after session_tree returns, leaving the editor widgets in place.
      h.chat.length = 0;

      const listed = await h.execute(CONTROL_TOOL, { action: "list" });
      assertPattern(listed.content, [{ type: "text", text: containing(saved.id) }]);
      const visible = h.renderUI(120);
      assert.ok(visible.includes("Skipped invalid subagent session records:"));
      assert.match(visible, /null-entry: data .*object/);
      assert.match(visible, /missing-entry: data .*object/);

      h.branch.splice(1);
      await h.emit(cleanRestore);
      assert.equal(h.renderUI(120), "");
      assert.equal(h.notify.mock.callCount(), 0);
    });
  }

  it("aborts the old branch and restores the tree branch without activating its own tools", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const old = sessions[0];
    const saved = spec({ id: "new-branch", file: "/sessions/new-branch.jsonl" });
    h.branch.push(entry("new-leaf", SESSION_ENTRY_TYPE, saved));
    h.setActiveTools(["read"]);
    h.setActiveTools.mock.resetCalls();
    await h.emit({ type: "session_tree", oldLeafId: "old-leaf", newLeafId: "new-leaf" });
    assert.equal(old.abort.mock.callCount(), 1);
    assert.equal(old.dispose.mock.callCount(), 1);
    assert.equal(h.setActiveTools.mock.callCount(), 0);
    assert.equal(h.sendMessage.mock.callCount(), 0);
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    assertPattern(listed.content, [{ type: "text", text: containing(saved.id) }]);
    assert.ok(!JSON.stringify(listed.content).includes(launched.details.runs[0].session));
    const resumed = await h.execute(SUBAGENT_TOOL, {
      runs: [{ session: saved.id, task: "resume branch" }],
    });
    const waiting = waitForRuns(resumed);
    await waitFor(() => assert.ok(sessions[1]?.prompt.mock.callCount()));
    assertPattern(
      sdk.SessionManager.open.mock.calls.map((call) => call.arguments),
      containsItems([[saved.file]]),
    );
    sessions[1].finish(assistant());
    assertShape((await waiting).details.runs, [{ session: saved.id, status: "done" }]);
    assert.equal(h.setActiveTools.mock.callCount(), 0);
  });

  for (const row of ["session_tree", "session_shutdown"] as const) {
    it(`keeps the state from a later ${JSON.stringify(row)} when tree transitions overlap`, async () => {
      const eventType = row;
      await h.emit({ type: "session_start", reason: "startup" });
      await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const old = sessions[0];
      old.abort.mock.mockImplementationOnce(async () => {});

      h.branch.push(
        entry("first-shared", SESSION_ENTRY_TYPE, spec({ id: "shared", name: "first scope" })),
        entry("first-invalid", SESSION_ENTRY_TYPE, null),
        entry("first-leaf", SESSION_ENTRY_TYPE, spec({ id: "first-only" })),
      );
      const first = h.emit({ type: "session_tree", oldLeafId: null, newLeafId: "first-leaf" });
      h.branch.splice(
        0,
        h.branch.length,
        entry("second-shared", SESSION_ENTRY_TYPE, spec({ id: "shared", name: "second scope" })),
        entry("second-invalid", SESSION_ENTRY_TYPE, null),
        entry("second-leaf", SESSION_ENTRY_TYPE, spec({ id: "second-only" })),
      );
      const second = h.emit(
        eventType === "session_tree"
          ? { type: "session_tree", oldLeafId: "first-leaf", newLeafId: "second-leaf" }
          : { type: "session_shutdown", reason: "quit" },
      );
      try {
        assert.equal(old.abort.mock.callCount(), 1);
        if (eventType === "session_tree") assert.ok(h.renderUI(120).includes("second-invalid:"));
      } finally {
        old.finish();
        await Promise.all([first, second]);
      }

      assert.equal(old.dispose.mock.callCount(), 1);
      if (eventType === "session_tree") assert.ok(h.renderUI(120).includes("second-invalid:"));
      const listed = await h.execute(CONTROL_TOOL, { action: "list" });
      const lines = listed.content.flatMap((part) =>
        part.type === "text" ? part.text.split("\n") : [],
      );
      assertPattern(
        lines,
        eventType === "session_tree"
          ? [containing("shared second scope: idle"), containing("second-only scout: idle")]
          : ["No subagent sessions."],
      );
    });
  }

  it("retries a failed session append before prompting and restores the continued session", async () => {
    mock
      .method(h.ctx.sessionManager, "getSessionFile")
      .mock.mockImplementation(() => "/sessions/parent.jsonl");
    h.appendEntry.mock.mockImplementationOnce(() => {
      throw new Error("Could not append the session entry");
    });
    h.appendEntry.mock.mockImplementation((customType, data) => {
      h.branch.push(entry(`saved-${h.branch.length + 1}`, customType, structuredClone(data)));
    });
    await h.emit({ type: "session_start", reason: "startup" });

    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "start session" }] });
    const [{ session: id, status }] = (await waitForRuns(first)).details.runs;
    assert.equal(status, "failed");
    assert.equal(sessions.flatMap(({ prompt }) => prompt.mock.calls).length, 0);
    const changed = stub<ExtensionToolContext>({ ...h.ctx, isProjectTrusted: () => false });
    const drifted = await h.execute(
      SUBAGENT_TOOL,
      { runs: [{ session: id, task: "runtime drift" }] },
      undefined,
      undefined,
      changed,
    );
    assertShape(drifted, {
      isError: true,
      content: [{ type: "text", text: matching(/settings that have changed/) }],
      structuredContent: {
        error: "SESSION_UNAVAILABLE",
        session: id,
        message: matching(/settings that have changed/),
      },
    });

    const retryTask = "retry session";
    const retried = await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: retryTask }] });
    const waitingForRetry = waitForRuns(retried);
    await waitFor(() =>
      assert.equal(sessions.at(-1)?.prompt.mock.calls.at(-1)?.arguments?.[0], retryTask),
    );
    sessions[sessions.length - 1].finish(assistant());
    assertShape((await waitingForRetry).details.runs, [{ session: id, status: "done" }]);
    assert.equal(sdk.createAgentSession.mock.callCount(), 1);

    await h.emit({ type: "session_tree", oldLeafId: null, newLeafId: h.branch.at(-1)?.id ?? null });
    assert.equal(h.appendEntry.mock.callCount(), 2);
    assert.equal(h.branch.length, 1);
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    assertPattern(listed.content, [{ type: "text", text: containing(id) }]);

    const restoreTask = "continue restored session";
    const restored = await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: restoreTask }] });
    const waitingForRestore = waitForRuns(restored);
    await waitFor(() =>
      assert.equal(sessions.at(-1)?.prompt.mock.calls.at(-1)?.arguments?.[0], restoreTask),
    );
    sessions[sessions.length - 1].finish(assistant());
    assertShape((await waitingForRestore).details.runs, [{ session: id, status: "done" }]);
    assert.equal(h.appendEntry.mock.callCount(), 2);
  });

  it("truncates UTF-8 output at whole code points within the payload byte cap", async () => {
    const output = `x${"😀".repeat(25600)}`;
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "large output" }] });
    const waiting = waitForRuns(launched);
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].finish(assistant({ content: [{ type: "text", text: output }] }));
    const [{ session, dispatchId }] = launched.details.runs;
    const result = await waiting;
    const text = result.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    const heading = `\n\n[output ${session} ${dispatchId}]\n`;
    const bodyStart = text.indexOf(heading);
    const noticeStart = text.indexOf("\n\n[Output truncated:");
    assert.ok(bodyStart > 0);
    assert.ok(noticeStart > bodyStart);
    const payload = text.slice(bodyStart + heading.length, noticeStart);
    assert.equal(payload.isWellFormed(), true);
    assert.equal(payload, `x${"😀".repeat(Math.floor((50 * 1024 - 1) / 4))}`);
    assert.ok(Buffer.byteLength(payload, "utf8") <= 50 * 1024);
    const fullOutputPath = text.match(/Full output: (.+?)\. Continue session/)?.[1];
    assert.ok(fullOutputPath);
    assert.equal(readFileSync(fullOutputPath, "utf8"), output);
    rmSync(fullOutputPath);
    assert.deepEqual(result.structuredContent, {
      runs: [
        {
          dispatchId,
          session,
          name: "large output",
          status: "done",
          output: payload,
          truncated: true,
          fullOutputPath,
        },
      ],
    });
    assert.equal(result.details.runs[0].output, output);
  });

  for (const row of ["shutdown", "tree"] as const) {
    it(`retires automatic delivery during ${JSON.stringify(row)} and completes existing waits`, async () => {
      const action = row;
      await h.emit({ type: "session_start", reason: "startup" });
      await h.emit({ type: "agent_start" });
      const old = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "pending delivery" }, { task: "unattended" }],
      });
      const [id] = old.details.runs.map((run) => run.session);
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "claimed on the old branch" }],
      });
      const waiting = waitForRuns(launched);
      await waitFor(() =>
        assert.equal(sessions.filter((session) => session.prompt.mock.calls.length).length, 3),
      );
      sessions[0].finish();
      await expectFinished([id]);
      assert.equal(h.sendMessage.mock.callCount(), 0);
      const waitingChild = sessions[2];
      waitingChild.abort.mock.mockImplementationOnce(async () => {});
      h.branch.push(entry("replacement", SESSION_ENTRY_TYPE, spec({ id })));
      const settled = mock.fn();
      const pending = h
        .emit(
          action === "shutdown"
            ? { type: "session_shutdown", reason: "quit" }
            : { type: "session_tree", oldLeafId: null, newLeafId: "replacement" },
        )
        .then(settled);
      try {
        await waitFor(() => assert.equal(waitingChild.abort.mock.callCount(), 1));
        assert.equal(settled.mock.callCount(), 0);
        for (const session of sessions) assert.equal(session.dispose.mock.callCount(), 0);
        assert.deepEqual((await h.execute(CONTROL_TOOL, { action: "list" })).content, [
          { type: "text", text: "No subagent sessions." },
        ]);
      } finally {
        waitingChild.finish();
      }
      await pending;
      assertShape((await waiting).details.runs, [
        { task: "claimed on the old branch", status: "aborted" },
      ]);
      for (const session of sessions) {
        assertPattern(
          session.extensionRunner.emit.mock.calls.map((call) => call.arguments),
          containsItems([
            [
              {
                type: "session_shutdown",
                reason: "quit",
              },
            ],
          ]),
        );
        assert.equal(session.dispose.mock.callCount(), 1);
      }
      assert.equal(await h.emit(beforeSettle()), undefined);
      await h.emit({ type: "agent_settled", aborted: false });
      assert.equal(h.sendMessage.mock.callCount(), 0);
      if (action === "shutdown") {
        assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);
        assert.deepEqual(h.setWidget.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);
        const branch = h.branch;
        h = harness();
        h.branch.push(...branch);
        await h.emit({ type: "session_start", reason: "startup" });
      }
      await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: "new branch" }] });
      await waitFor(() => assert.ok(sessions[3]?.prompt.mock.callCount()));
      sessions[3].finish();
      await waitFor(() => assert.equal(h.sendMessage.mock.callCount(), 1));
      assertShape(h.sendMessage.mock.calls[0].arguments[0].details, {
        runs: [{ session: id, task: "new branch" }],
      });
    });
  }

  it("rejects new background runs while parent shutdown is closing a child", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const originalTask = "run before shutdown";
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: originalTask }] });
    await waitFor(() =>
      assert.equal(sessions[0]?.prompt.mock.calls.at(-1)?.arguments?.[0], originalTask),
    );
    const child = sessions[0];

    let releaseCleanup = () => {};
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    child.extensionRunner.emit.mock.mockImplementationOnce(() => cleanupGate);
    const shutdown = { type: "session_shutdown", reason: "quit" } as const;
    const closing = h.emit(shutdown);
    try {
      await waitFor(() =>
        assertPattern(
          child.extensionRunner.emit.mock.calls.map((call) => call.arguments),
          containsItems([[shutdown]]),
        ),
      );
      assert.equal(child.dispose.mock.callCount(), 0);
      assert.deepEqual(
        await h.execute(SUBAGENT_TOOL, { runs: [{ task: "run during shutdown" }] }),
        {
          isError: true,
          content: [{ type: "text", text: "Subagent sessions were shut down." }],
          details: { runs: [] },
          structuredContent: {
            error: "SESSIONS_SHUT_DOWN",
            message: "Subagent sessions were shut down.",
          },
        },
      );
    } finally {
      releaseCleanup();
      await closing;
    }

    assert.deepEqual(
      sessions.flatMap(({ prompt }) =>
        prompt.mock.calls.map((call) => call.arguments).map(([task]) => task),
      ),
      [originalTask],
    );
  });

  it("awaits a pending session creation on shutdown and closes the late session without a follow-up", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const create = sdk.createAgentSession;
    sdk.createAgentSession.mock.mockImplementationOnce(async (options) => {
      await gate;
      return create(options);
    });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "opening" }] });
    await waitFor(() => assert.equal(sdk.createAgentSession.mock.callCount(), 1));
    const settled = mock.fn();
    const closing = h.emit({ type: "session_shutdown", reason: "quit" }).then(settled);
    await Promise.resolve();
    assert.equal(settled.mock.callCount(), 0);
    release();
    await closing;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].prompt.mock.callCount(), 0);
    assertPattern(
      sessions[0].extensionRunner.emit.mock.calls.map((call) => call.arguments),
      containsItems([
        [
          {
            type: "session_shutdown",
            reason: "quit",
          },
        ],
      ]),
    );
    assert.equal(sessions[0].dispose.mock.callCount(), 1);
    assert.equal(h.appendEntry.mock.callCount(), 0);
    assert.equal(h.sendMessage.mock.callCount(), 0);
  });

  it("clears UI status even when shutting down a child session fails", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "background" }] });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].extensionRunner.emit.mock.mockImplementationOnce(async () => {
      for (const [onError] of sessions[0].extensionRunner.onError.mock.calls.map(
        (call) => call.arguments,
      )) {
        onError({
          extensionPath: "broken-extension.ts",
          event: "session_shutdown",
          error: "Shutdown hook failed",
        });
      }
    });
    h.setStatus.mock.resetCalls();
    const closing = h.emit({ type: "session_shutdown", reason: "quit" });
    await assert.rejects(closing, (error) => {
      assert.ok(
        error instanceof Error && error.message.includes("Failed to close subagent sessions."),
      );
      return true;
    });
    await assert.rejects(closing, (error) => {
      assert.ok(error instanceof AggregateError);
      return true;
    });
    await assert.rejects(closing, (error) => {
      assertShape(error, {
        errors: [
          {
            message: "Subagent session shutdown failed: broken-extension.ts: Shutdown hook failed",
          },
        ],
      });
      return true;
    });
    assert.equal(sessions[0].dispose.mock.callCount(), 1);
    assert.deepEqual(
      h.setStatus.mock.calls.map((call) => call.arguments),
      [[UI_KEY, undefined]],
    );
    assert.equal(h.sendMessage.mock.callCount(), 0);
    h.setStatus.mock.resetCalls();
    await h.emit({ type: "session_shutdown", reason: "quit" });
    assert.equal(h.setStatus.mock.callCount(), 0);
  });

  it("reports new usage when a previously reported session runs again", async () => {
    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }] });
    const waitingForFirst = waitForRuns(first);
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    sessions[0].finish(assistant());
    const firstResult = await waitingForFirst;
    const id = firstResult.details.runs[0].session;
    assert.deepEqual(firstResult.usage, usage());
    const second = await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: "second" }] });
    const waitingForSecond = waitForRuns(second);
    await waitFor(() => assert.equal(sessions[0].prompt.mock.callCount(), 2));
    sessions[0].finish(assistant({ usage: usage(2) }));
    assert.deepEqual((await waitingForSecond).usage, usage(2));
    assert.equal(sdk.createAgentSession.mock.callCount(), 1);
    assert.deepEqual(
      (await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] })).usage,
      usage(0),
    );
  });

  for (const row of [1, 2, 4]) {
    describe(`usage with ${JSON.stringify(row)} concurrent runs`, () => {
      const count = row;
      const tasks = () => Array.from({ length: count }, (_, i) => ({ task: `task-${i}` }));
      const expected = () => usage((count * (count + 1)) / 2);
      async function complete() {
        await waitFor(() =>
          assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, count),
        );
        for (let i = count - 1; i >= 0; i--) sessions[i].finish(assistant({ usage: usage(i + 1) }));
      }
      async function expectNoRepeat(ids: string[]) {
        for (const action of ["wait", "wait", "stop"]) {
          const result = await h.execute(CONTROL_TOOL, { action, sessions: ids });
          assert.deepEqual(result.usage, usage(0));
        }
      }

      it("reports claimed background usage once across concurrent waits", async () => {
        const launched = await h.execute(SUBAGENT_TOOL, { runs: tasks() });
        const ids = launched.details.runs.map((r) => r.session);
        const waiting = h.execute(CONTROL_TOOL, { action: "wait" });
        const again = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids });
        await complete();
        assert.deepEqual((await waiting).usage, expected());
        assert.deepEqual((await again).usage, usage(0));
        await expectNoRepeat(ids);
        assert.equal(h.sendMessage.mock.callCount(), 0);
      });

      it("reports completed background usage once in a later wait after follow-up delivery", async () => {
        const launched = await h.execute(SUBAGENT_TOOL, { runs: tasks() });
        await complete();
        const ids = launched.details.runs.map((run) => run.session);
        await expectFinished(ids);
        assertPattern(
          h.sendMessage.mock.calls.map((call) => call.arguments),
          [
            [
              shape({
                details: {
                  runs: [
                    shape({
                      session: ids[count - 1],
                      usage: shape(usage(count)),
                    }),
                  ],
                },
              }),
              { deliverAs: "followUp", triggerTurn: true },
            ],
          ],
        );
        const boundary = await h.emit(beforeSettle());
        if (count === 1) {
          assert.equal(boundary, undefined);
        } else {
          assertShape(boundary, {
            entries: [
              {
                details: {
                  runs: ids
                    .slice(0, -1)
                    .reverse()
                    .map((id, index) =>
                      shape({
                        session: id,
                        usage: shape(usage(count - 1 - index)),
                      }),
                    ),
                },
              },
            ],
            continue: true,
          });
        }
        await h.emit({ type: "agent_settled", aborted: false });
        const collected = await h.execute(CONTROL_TOOL, {
          action: "wait",
          sessions: launched.details.runs.map((run) => run.session),
        });
        assert.equal(collected.details.runs.length, count);
        assert.deepEqual(collected.usage, expected());
        await expectNoRepeat(launched.details.runs.map((r) => r.session));
        assert.equal(h.sendMessage.mock.callCount(), 1);
      });
    });
  }
  for (const row of [
    ["list", true],
    ["agents", true],
    ["peek", true],
    ["wait", true],
    ["stop", true],
    ["steer", true],
    ["feedback", false],
    ["save_agent", false],
  ] as const) {
    it(`validates control action ${JSON.stringify(row)} through the tool schema`, () => {
      const [action, accepted] = row;
      const tool = h.tools.get(CONTROL_TOOL);
      if (!tool) throw new Error("Missing control tool");
      assert.equal(Check(tool.parameters, { action }), accepted);
    });
  }

  for (const row of [
    ["any", true],
    ["all", true],
    ["first", false],
  ] as const) {
    it(`validates wait until ${JSON.stringify(row)} through the tool schema`, () => {
      const [until, accepted] = row;
      const tool = h.tools.get(CONTROL_TOOL);
      if (!tool) throw new Error("Missing control tool");
      assert.equal(Check(tool.parameters, { action: "wait", until }), accepted);
    });
  }

  for (const row of [
    [undefined, true],
    [0, false],
    [1, true],
    [3600, true],
    [3601, false],
    [1.5, false],
    ["1", false],
  ] as const) {
    it(`validates wait timeout ${JSON.stringify(row)} through the control schema`, () => {
      const [timeout, accepted] = row;
      const control = h.tools.get(CONTROL_TOOL);
      if (!control) throw new Error("Missing control tool");
      assert.equal(Check(control.parameters, { action: "wait", timeout }), accepted);
    });
  }

  for (const row of [
    { label: "no extra fields", extras: {}, accepted: true },
    { label: "background true", extras: { background: true }, accepted: false },
    { label: "background false", extras: { background: false }, accepted: false },
    { label: "timeout", extras: { timeout: 5 }, accepted: false },
    { label: "unknown field", extras: { unexpected: true }, accepted: false },
  ]) {
    it(`validates dispatch arguments with ${row.label}`, () => {
      const { extras, accepted } = row;
      const dispatch = h.tools.get(SUBAGENT_TOOL);
      if (!dispatch) throw new Error("Missing dispatch tool");
      assert.equal(
        Check(dispatch.parameters, { runs: [{ task: "inspect" }], ...extras }),
        accepted,
      );
    });
  }

  describe("agent presets", () => {
    let root: string;
    let agentDir: string;
    let cwd: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "pi-index-agents-"));
      agentDir = join(root, "user");
      cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      process.env.PI_CODING_AGENT_DIR = agentDir;
      sdk.getAgentDir.mock.mockImplementation(() => agentDir);
      h.ctx.cwd = cwd;
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
    });

    function defineAgent(
      name: string,
      settings: Partial<
        Pick<AgentDefinition, "description" | "tools" | "model" | "thinking" | "role">
      > = {},
      scope: "user" | "project" = "user",
    ): string {
      const dir = scope === "user" ? join(agentDir, "agents") : join(cwd, ".pi", "agents");
      const file = join(dir, `${name}.md`);
      const { role = "Agent role", ...fields } = settings;
      const frontmatter = Object.entries({ name, description: `${name} work`, ...fields })
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join("\n");
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `---\n${frontmatter}\n---\n\n${role}\n`);
      return file;
    }

    for (const row of [false, true]) {
      it(`uses trusted agent precedence when reporting reached tools, trusted=${JSON.stringify(row)}`, async () => {
        const trusted = row;
        defineAgent("scout", { tools: ["mcp__user__ping"] });
        defineAgent("scout", { tools: ["mcp__project__ping"] }, "project");
        h.ctx.isProjectTrusted = () => trusted;
        await h.emit({ type: "session_start", reason: "startup" });
        const reach = h.tools.get(SUBAGENT_TOOL)?.reachesTools;
        assert.deepEqual(reach?.({ runs: [{ agent: "scout", task: "inspect" }] }), [
          trusted ? "mcp__project__ping" : "mcp__user__ping",
        ]);
        assert.deepEqual(
          reach?.({ runs: [{ agent: "scout", task: "inspect", tools: ["read"] }] }),
          [],
        );
      });
    }

    it("reports an agent wildcard and inherits no MCP tools when its tools are omitted", async () => {
      defineAgent("wild", { tools: ["mcp__*"] });
      defineAgent("default");
      await h.emit({ type: "session_start", reason: "startup" });
      const reach = h.tools.get(SUBAGENT_TOOL)?.reachesTools;
      assert.equal(reach?.({ runs: [{ agent: "wild", task: "inspect" }] }), "all");
      assert.deepEqual(reach?.({ runs: [{ agent: "default", task: "inspect" }] }), []);
    });

    function defineInvalidAgents(): string[] {
      const thinking = defineAgent("bad-thinking");
      writeFileSync(
        thinking,
        "---\nname: bad-thinking\ndescription: Invalid agent\nthinking: hihg\n---",
      );
      const blank = defineAgent("blank", {}, "project");
      writeFileSync(blank, '---\nname: " "\ndescription: Invalid agent\n---');
      return [
        `Agent file ${thinking}: thinking "hihg" is not one of ${THINKING_LEVELS.join(", ")}.`,
        `Agent file ${blank}: name must not be blank.`,
      ];
    }

    function textOf(result: AgentToolResult<Details>): string {
      return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    }

    async function restore(specs: SessionSpec[]): Promise<void> {
      h.branch.push(
        ...specs.map((saved, index) => entry(String(index), SESSION_ENTRY_TYPE, saved)),
      );
      await h.emit({ type: "session_start", reason: "startup" });
    }

    for (const row of [
      { name: "  custom reviewer  ", expected: "custom reviewer" },
      { name: '  reviewer "quoted"  ', expected: 'reviewer "quoted"' },
      { name: " \t researcher \t ", expected: "researcher" },
    ]) {
      it(`dispatches the trimmed name from quoted frontmatter: ${row.name}`, async () => {
        const { name, expected } = row;
        const dir = join(agentDir, "agents");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "custom.md"),
          `---\nname: ${JSON.stringify(name)}\ndescription: Custom agent\n---\n\nCustom role\n`,
        );
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ agent: expected, task: "inspect" }],
        });
        const waiting = waitForRuns(launched);
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        assertPattern(
          h.appendEntry.mock.calls.map((call) => call.arguments),
          containsItems([
            [SESSION_ENTRY_TYPE, shape({ agent: expected, name: expected, role: "Custom role" })],
          ]),
        );
        sessions[0].finish(assistant());
        assertShape((await waiting).details.runs, [
          { agent: expected, name: expected, role: "Custom role", status: "done" },
        ]);
      });
    }

    for (const row of THINKING_LEVELS) {
      it(`accepts thinking ${JSON.stringify(row)} in the dispatch schema`, () => {
        const thinking = row;
        const tool = h.tools.get(SUBAGENT_TOOL);
        if (!tool) throw new Error("Missing dispatch tool");
        assert.equal(Check(tool.parameters, { runs: [{ task: "inspect", thinking }] }), true);
      });
    }

    it("rejects unsupported thinking in the dispatch schema", () => {
      const tool = h.tools.get(SUBAGENT_TOOL);
      if (!tool) throw new Error("Missing dispatch tool");
      assert.equal(Check(tool.parameters, { runs: [{ task: "inspect", thinking: "hgh" }] }), false);
    });

    describe("bundled agents", () => {
      it("lists the bundled scope for every packaged agent", async () => {
        const result = await h.execute(CONTROL_TOOL, { action: "agents" });
        const text = textOf(result);
        for (const name of ["researcher", "reviewer", "scout", "test-writer", "worker"]) {
          assert.ok(text.includes(`${name} (bundled):`));
        }
        assert.deepEqual(result.details, { runs: [] });
      });

      for (const row of [
        {
          name: "researcher",
          tools: ["read", "grep", "find", "ls", "bash", "*search*", "*fetch*"],
        },
        { name: "reviewer", tools: ["read", "grep", "find", "ls", "bash"] },
        { name: "scout", tools: ["read", "grep", "find", "ls"] },
        { name: "test-writer", tools: ["read", "bash", "write", "edit"] },
        { name: "worker", tools: ["read", "bash", "write", "edit"] },
      ]) {
        it(`starts ${row.name} with its packaged role and tool scope`, async () => {
          const { name, tools } = row;
          const { body } = parseFrontmatter(
            readFileSync(new URL(`../agents/${name}.md`, import.meta.url), "utf8"),
          );
          h.setActiveTools(["read", "bash", "write", "edit", SUBAGENT_TOOL, CONTROL_TOOL]);
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ agent: name, task: "Inspect the change" }],
          });
          const waiting = waitForRuns(launched);
          await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
          assertPattern(
            h.appendEntry.mock.calls.map((call) => call.arguments),
            [
              [
                SESSION_ENTRY_TYPE,
                shape({
                  agent: name,
                  role: body.trim(),
                  tools,
                }),
              ],
            ],
          );
          assertPattern(
            sdk.createAgentSession.mock.calls.map((call) => call.arguments),
            containsItems([
              [
                shape({
                  tools: [...tools, "mcp__"],
                  excludeTools: [SUBAGENT_TOOL, CONTROL_TOOL],
                }),
              ],
            ]),
          );
          assert.equal(sessions[0].tools.has("agent_memory"), false);
          const options = loaders[0]?.options;
          assert.ok(options?.appendSystemPromptOverride?.(["Base prompt"])?.includes(body.trim()));
          sessions[0].finish(assistant());
          assertShape((await waiting).details.runs, [
            { agent: name, role: body.trim(), tools, status: "done" },
          ]);
        });
      }
    });

    describe("model choices", () => {
      function configureModels(content: unknown, project = false): string {
        const file = pluginConfigPath(project ? join(cwd, ".pi") : agentDir, "pi-subagents");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(content));
        return file;
      }

      async function promptSections(): Promise<Record<string, string>> {
        const sections = { existing: "Keep this section" };
        const event: BeforeAgentStartEvent = {
          type: "before_agent_start",
          messageType: "user",
          prompt: "Delegate a task",
          systemPrompt: "Existing prompt",
          systemPromptOptions: stub<BeforeAgentStartEvent["systemPromptOptions"]>({ sections }),
        };
        await h.emit(event);
        return event.systemPromptOptions.sections;
      }

      for (const row of [undefined, {}, { models: {} }]) {
        it(`omits the section for absent or empty config ${JSON.stringify(row)}`, async () => {
          const config = row;
          if (config !== undefined) configureModels(config);
          assert.deepEqual(await promptSections(), { existing: "Keep this section" });
        });
      }

      it("does not read config or add a section when the dispatch tool is inactive", async () => {
        configureModels({ models: { "openai/unique": {} } });
        h.setActiveTools(["read", CONTROL_TOOL]);
        const read = readChoices;
        assert.deepEqual(await promptSections(), { existing: "Keep this section" });
        assert.equal(read.mock.callCount(), 0);
      });

      it("lists available and unavailable models and preserves other prompt sections", async () => {
        configureModels({
          models: {
            "openai/unique": { description: "Routine tasks", thinking: "low" },
            "other/unique": { description: "Deep analysis", thinking: "high" },
          },
        });
        h.ctx.modelRegistry = modelRegistry([model()]);
        const sections = await promptSections();
        assert.equal(sections.existing, "Keep this section");
        assert.deepEqual(sections[MODELS_SECTION]?.split("\n").slice(1), [
          "- openai/unique (thinking low): Routine tasks",
          "- other/unique (thinking high, unavailable now): Deep analysis",
        ]);
      });

      for (const row of [false, true]) {
        it(`uses project trust when building the prompt, trusted=${JSON.stringify(row)}`, async () => {
          const trusted = row;
          configureModels({ models: { "openai/unique": { description: "User choice" } } });
          configureModels({ models: { "openai/unique": { description: "Project choice" } } }, true);
          h.ctx.isProjectTrusted = () => trusted;
          assert.deepEqual((await promptSections())[MODELS_SECTION]?.split("\n").slice(1), [
            `- openai/unique: ${trusted ? "Project" : "User"} choice`,
          ]);
        });
      }

      for (const row of [false, true]) {
        it(`includes the file and invalid field in config errors, project=${JSON.stringify(row)}`, async () => {
          const project = row;
          const file = configureModels(
            { models: { "openai/unique": { description: "Useful", thinking: "hgh" } } },
            project,
          );
          const sections = await promptSections();
          assert.equal(sections.existing, "Keep this section");
          assert.ok(sections[MODELS_SECTION].includes(file));
          assert.ok(sections[MODELS_SECTION].includes('models["openai/unique"].thinking'));
          assert.ok(
            sections[MODELS_SECTION].includes(
              "Tell the user. Until it is fixed, a new run that gives a model, or starts an agent that gives one, fails unless the run or its agent also gives thinking; leave model out to use the current one.",
            ),
          );
        });
      }

      for (const row of [
        { label: "run model", preset: {}, request: { model: "unique" } },
        { label: "agent model", preset: { model: "unique" }, request: {} },
      ]) {
        it(`rejects a ${row.label} without thinking when config is invalid`, async () => {
          const { preset, request } = row;
          const file = configureModels({
            models: { "openai/unique": { description: "Useful", thinking: "hgh" } },
          });
          defineAgent("configured", preset);
          await expectRejectedBatch(
            [
              { task: "valid default" },
              { agent: "configured", task: "requires model config", ...request },
            ],
            `${file}: models["openai/unique"].thinking`,
          );
        });
      }

      for (const row of [
        {
          label: "run model and run thinking",
          preset: {},
          request: { model: "unique", thinking: "off" },
          expected: "off",
        },
        {
          label: "run model and agent thinking",
          preset: { thinking: "low" as const },
          request: { model: "unique" },
          expected: "low",
        },
        {
          label: "agent model and run thinking",
          preset: { model: "unique" },
          request: { thinking: "medium" },
          expected: "medium",
        },
        {
          label: "agent model and agent thinking",
          preset: { model: "unique", thinking: "low" as const },
          request: {},
          expected: "low",
        },
      ]) {
        it(`dispatches with ${row.label} despite invalid config`, async () => {
          const { preset, request, expected } = row;
          configureModels({
            models: { "openai/unique": { description: "Useful", thinking: "hgh" } },
          });
          defineAgent("configured", preset);
          const read = readChoices;
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ agent: "configured", task: "inspect", ...request }],
          });
          const waiting = waitForRuns(launched);
          await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
          assert.equal(read.mock.callCount(), 0);
          assertPattern(
            sdk.createAgentSession.mock.calls.map((call) => call.arguments),
            containsItems([[shape({ thinkingLevel: expected })]]),
          );
          sessions[0].finish(assistant());
          assertShape((await waiting).details.runs, [
            { model: "openai/unique", thinking: expected, status: "done" },
          ]);
        });
      }

      it("reads config and model availability again on the next turn", async () => {
        configureModels({ models: { "openai/unique": { description: "First choice" } } });
        assert.ok((await promptSections())[MODELS_SECTION].includes("First choice"));
        configureModels({ models: { "openai/next": { description: "Next choice" } } });
        h.ctx.modelRegistry = modelRegistry([model("next")]);
        assert.deepEqual((await promptSections())[MODELS_SECTION]?.split("\n").slice(1), [
          "- openai/next: Next choice",
        ]);
      });

      for (const row of [
        {
          label: "run over agent and list",
          preset: { model: "unique", thinking: "low" as const },
          request: { thinking: "medium" },
          expected: "medium",
          readsList: false,
        },
        {
          label: "run off over list",
          preset: {},
          request: { model: "unique", thinking: "off" },
          expected: "off",
          readsList: false,
        },
        {
          label: "agent over list",
          preset: { model: "unique", thinking: "low" as const },
          request: {},
          expected: "low",
          readsList: false,
        },
        {
          label: "agent off over list",
          preset: { model: "unique", thinking: "off" as const },
          request: {},
          expected: "off",
          readsList: false,
        },
        {
          label: "agent thinking with run model",
          preset: { model: "parent", thinking: "low" as const },
          request: { model: "unique" },
          expected: "low",
          readsList: false,
        },
        {
          label: "listed run model",
          preset: {},
          request: { model: "openai/unique" },
          expected: "high",
          readsList: true,
        },
        {
          label: "listed run model by unique id",
          preset: {},
          request: { model: "unique" },
          expected: "high",
          readsList: true,
        },
        {
          label: "listed agent model",
          preset: { model: "unique" },
          request: {},
          expected: "high",
          readsList: true,
        },
        {
          label: "unlisted run model",
          preset: {},
          request: { model: "parent" },
          expected: "medium",
          readsList: true,
        },
        { label: "inherited model", preset: {}, request: {}, expected: "medium", readsList: false },
      ]) {
        it(`resolves thinking for ${row.label}`, async () => {
          const { preset, request, expected, readsList } = row;
          configureModels({
            models: { "openai/unique": { description: "Useful", thinking: "high" } },
          });
          defineAgent("researcher", preset);
          h.ctx.model = model();
          h.ctx.modelRegistry = modelRegistry([model(), model("parent")]);
          const read = readChoices;
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ task: "inspect", agent: "researcher", ...request }],
          });
          assert.equal(launched.details.runs[0].thinking, expected);
          assert.equal(read.mock.callCount(), readsList ? 1 : 0);
          await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
          assertPattern(
            h.appendEntry.mock.calls.map((call) => call.arguments),
            containsItems([[SESSION_ENTRY_TYPE, shape({ thinking: expected })]]),
          );
          assertPattern(
            sdk.createAgentSession.mock.calls.map((call) => call.arguments),
            containsItems([[shape({ thinkingLevel: expected })]]),
          );
        });
      }

      it("inherits the current level when the selected list entry has no thinking", async () => {
        configureModels({ models: { "openai/unique": { description: "Useful" } } });
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "inspect", model: "unique" }],
        });
        assert.equal(launched.details.runs[0].thinking, "medium");
      });

      for (const row of [
        { reasoning: true, thinking: "xhigh", expected: "high" },
        { reasoning: false, thinking: "high", expected: "off" },
      ]) {
        it(`clamps listed thinking ${row.thinking} for reasoning=${row.reasoning}`, async () => {
          const { reasoning, thinking, expected } = row;
          configureModels({ models: { "openai/unique": { description: "Useful", thinking } } });
          h.ctx.modelRegistry = modelRegistry([{ ...model(), reasoning }]);
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ task: "inspect", model: "unique" }],
          });
          assert.equal(launched.details.runs[0].thinking, expected);
          await waitFor(() =>
            assertPattern(
              sdk.createAgentSession.mock.calls.map((call) => call.arguments),
              containsItems([[shape({ thinkingLevel: expected })]]),
            ),
          );
        });
      }

      for (const row of [false, true]) {
        it(`uses project trust for listed thinking, trusted=${JSON.stringify(row)}`, async () => {
          const trusted = row;
          configureModels({
            models: { "openai/unique": { description: "User choice", thinking: "low" } },
          });
          configureModels(
            { models: { "openai/unique": { description: "Project choice", thinking: "high" } } },
            true,
          );
          h.ctx.isProjectTrusted = () => trusted;
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ task: "inspect", model: "unique" }],
          });
          assert.equal(launched.details.runs[0].thinking, trusted ? "high" : "low");
        });
      }

      for (const row of [false, true]) {
        it(`does not read invalid config when no model is chosen, agent=${JSON.stringify(row)}`, async () => {
          const useAgent = row;
          configureModels({ models: { "openai/unique": {} } });
          if (useAgent) defineAgent("researcher");
          const read = readChoices;
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ task: "inspect", agent: useAgent ? "researcher" : undefined }],
          });
          assertShape(launched.details.runs[0], {
            model: "openai/unique",
            thinking: "medium",
          });
          assert.equal(read.mock.callCount(), 0);
        });
      }
    });

    for (const row of [
      { source: "parent", preset: {}, overrides: {}, model: "parent", thinking: "medium" },
      {
        source: "agent",
        preset: { model: "preset", thinking: "high" as const },
        overrides: {},
        model: "preset",
        thinking: "high",
      },
      {
        source: "run",
        preset: { model: "preset", thinking: "high" as const },
        overrides: { model: "override", thinking: "low" },
        model: "override",
        thinking: "low",
      },
    ]) {
      it(`resolves model and thinking from the ${row.source}`, async () => {
        const { preset, overrides, model: selected, thinking } = row;
        defineAgent("researcher", preset);
        h.ctx.model = model("parent");
        h.ctx.modelRegistry = modelRegistry([model("parent"), model("preset"), model("override")]);
        const create = mock.method(SubagentRegistry.prototype, "create");
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "inspect", agent: "researcher", ...overrides }],
        });
        assertPattern(
          create.mock.calls.map((call) => call.arguments),
          [
            [
              shape({
                agent: "researcher",
                name: "researcher",
                role: "Agent role",
                cwd,
                model: `openai/${selected}`,
                thinking,
                tools: ["read", "bash"],
              }),
            ],
          ],
        );
        assertShape(launched.details.runs[0], { agent: "researcher", name: "researcher" });
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        assert.equal(sessions[0].tools.has("agent_memory"), false);
      });
    }

    it("appends the run role and lets its name and cwd override the agent defaults", async () => {
      defineAgent("researcher", { role: "Find evidence" });
      mkdirSync(join(cwd, "nested"));
      const create = mock.method(SubagentRegistry.prototype, "create");
      await h.execute(SUBAGENT_TOOL, {
        runs: [
          {
            agent: "researcher",
            task: "inspect",
            name: "focused",
            role: "Check tests",
            cwd: "nested",
          },
        ],
      });
      assertPattern(
        create.mock.calls.map((call) => call.arguments),
        containsItems([
          [
            shape({
              name: "focused",
              agent: "researcher",
              role: "Find evidence\n\nCheck tests",
              cwd: join(cwd, "nested"),
            }),
          ],
        ]),
      );
    });

    it("does not append prompt content for an agent without a role", async () => {
      defineAgent("empty", { role: "" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ agent: "empty", task: "inspect" }],
      });
      const waiting = waitForRuns(launched);
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const options = loaders[0]?.options;
      assert.deepEqual(options?.appendSystemPromptOverride?.(["Base prompt"]), ["Base prompt"]);
      sessions[0].finish(assistant());
      assert.equal((await waiting).details.runs[0].status, "done");
    });

    for (const row of [
      { label: "parent defaults", preset: undefined, request: undefined, tools: ["read", "bash"] },
      { label: "agent tools", preset: ["grep"], request: undefined, tools: ["grep"] },
      { label: "empty agent tools", preset: [], request: undefined, tools: [] },
      {
        label: "deduplicated agent tools",
        preset: ["grep", "grep", SUBAGENT_TOOL, CONTROL_TOOL],
        request: undefined,
        tools: ["grep"],
      },
      { label: "run replaces agent tools", preset: ["grep"], request: ["find"], tools: ["find"] },
      {
        label: "empty run replaces MCP agent tools",
        preset: ["mcp__server__*"],
        request: [],
        tools: [],
      },
      {
        label: "deduplicated run tools",
        preset: ["grep"],
        request: ["find", "find", SUBAGENT_TOOL, CONTROL_TOOL, "subagent_extra"],
        tools: ["find", "subagent_extra"],
      },
    ]) {
      it(`selects ${row.label}`, async () => {
        const { preset, request, tools } = row;
        defineAgent("researcher", { tools: preset });
        h.setActiveTools([
          "read",
          "read",
          "bash",
          "mcp__server__search",
          "list_mcp_resources",
          "list_mcp_resource_templates",
          "read_mcp_resource",
          SUBAGENT_TOOL,
          CONTROL_TOOL,
        ]);
        const params = { runs: [{ agent: "researcher", task: "inspect", tools: request }] };
        await h.emit({ type: "session_start", reason: "startup" });
        assert.deepEqual(h.tools.get(SUBAGENT_TOOL)?.reachesTools?.(params), []);
        const launched = await h.execute(SUBAGENT_TOOL, params);
        const waiting = waitForRuns(launched);
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        assertPattern(
          h.appendEntry.mock.calls.map((call) => call.arguments),
          containsItems([
            [SESSION_ENTRY_TYPE, shape({ tools, agent: "researcher", role: "Agent role" })],
          ]),
        );
        assertPattern(
          sdk.createAgentSession.mock.calls.map((call) => call.arguments),
          containsItems([
            [
              shape({
                tools: [...tools, "mcp__"],
                excludeTools: [SUBAGENT_TOOL, CONTROL_TOOL],
              }),
            ],
          ]),
        );
        sessions[0].finish(assistant());
        assertShape((await waiting).details.runs, [{ tools, status: "done" }]);
      });
    }

    it("discovers once for a batch and rejects an unknown agent before starting any run", async () => {
      defineAgent("researcher");
      const discover = discoverAgents;
      await expectRejectedBatch(
        [
          { task: "plain" },
          { agent: "researcher", task: "valid" },
          { agent: "missing", task: "invalid" },
        ],
        'Unknown agent "missing". subagent_control agents lists them.',
      );
      assertPattern(
        discover.mock.calls.map((call) => call.arguments),
        [[cwd, true, isArray]],
      );
      discover.mock.resetCalls();
      await h.execute(SUBAGENT_TOOL, {
        runs: [
          { agent: "researcher", task: "one" },
          { agent: "researcher", task: "two" },
        ],
      });
      assertPattern(
        discover.mock.calls.map((call) => call.arguments),
        [[cwd, true, isArray]],
      );
    });

    for (const row of [false, true]) {
      it(`reports an unknown agent with only relevant diagnostics, skipped=${JSON.stringify(row)}`, async () => {
        const skipped = row;
        defineAgent("valid");
        const problems = skipped ? defineInvalidAgents() : [];
        const discover = discoverAgents;
        const message = skipped
          ? `Unknown agent "missing". Agent files skipped as invalid, one of which may be it:\n${problems.join("\n")}\nsubagent_control agents lists them.`
          : 'Unknown agent "missing". subagent_control agents lists them.';
        const rejected = await h.execute(SUBAGENT_TOOL, {
          runs: [
            { agent: "valid", task: "valid" },
            { agent: "missing", task: "invalid" },
          ],
        });
        assert.deepEqual(rejected, {
          isError: true,
          content: [{ type: "text", text: message }],
          details: { runs: [] },
          structuredContent: {
            error: "UNKNOWN_AGENT",
            agent: "missing",
            message,
          },
        });
        assert.deepEqual(
          discover.mock.calls.map((call) => call.arguments),
          [[cwd, true, problems]],
        );
        assert.equal(sdk.createAgentSession.mock.callCount(), 0);
        assert.equal(h.appendEntry.mock.callCount(), 0);
      });
    }

    it("starts valid agents despite invalid files and discovers only once for the batch", async () => {
      defineAgent("valid");
      const problems = defineInvalidAgents();
      const discover = discoverAgents;
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { agent: "valid", task: "one" },
          { agent: "valid", task: "two" },
        ],
      });
      const waiting = waitForRuns(launched);
      await waitFor(() => {
        assert.equal(sessions.length, 2);
        for (const session of sessions) assert.ok(session.prompt.mock.callCount());
      });
      for (const session of sessions) session.finish(assistant());
      assertShape((await waiting).details.runs, [
        { agent: "valid", status: "done" },
        { agent: "valid", status: "done" },
      ]);
      assert.deepEqual(
        discover.mock.calls.map((call) => call.arguments),
        [[cwd, true, problems]],
      );
    });

    for (const row of [false, true]) {
      it(`appends invalid file diagnostics only when files were skipped, skipped=${JSON.stringify(row)}`, async () => {
        const skipped = row;
        defineAgent("valid");
        const listing = textOf(await h.execute(CONTROL_TOOL, { action: "agents" }));
        const problems = skipped ? defineInvalidAgents() : [];
        const discover = discoverAgents;
        discover.mock.resetCalls();
        const result = await h.execute(CONTROL_TOOL, { action: "agents" });
        assert.equal(
          textOf(result),
          skipped
            ? `${listing}\n\nSkipped as invalid, tell the user:\n${problems.join("\n")}`
            : listing,
        );
        assert.ok(textOf(result).includes("- valid (user): valid work [default tools]"));
        assert.deepEqual(result.details, { runs: [] });
        assert.deepEqual(
          discover.mock.calls.map((call) => call.arguments),
          [[cwd, true, problems]],
        );
      });
    }

    for (const row of [false, true]) {
      it(`lists agents with model and tool metadata, trusted=${JSON.stringify(row)}`, async () => {
        const trusted = row;
        defineAgent("shared");
        defineAgent("empty");
        defineAgent("shared", { description: "Project definition" }, "project");
        defineAgent("worker", { model: "openai/unique", thinking: "high", tools: ["read"] });
        h.ctx.isProjectTrusted = () => trusted;
        const result = await h.execute(CONTROL_TOOL, { action: "agents" });
        const lines = textOf(result).split("\n");
        assert.ok(
          lines.includes(
            trusted
              ? "- shared (project): Project definition [default tools]"
              : "- shared (user): shared work [default tools]",
          ),
        );
        assert.ok(lines.includes("- empty (user): empty work [default tools]"));
        assert.ok(
          lines.includes("- worker (user): worker work [openai/unique; high; tools: read]"),
        );
        assert.deepEqual(result.details, { runs: [] });
        assertShape(result.structuredContent, {
          agents: containsItems([
            {
              name: "shared",
              description: trusted ? "Project definition" : "shared work",
              scope: trusted ? "project" : "user",
            },
            { name: "empty", description: "empty work", scope: "user" },
            {
              name: "worker",
              description: "worker work",
              scope: "user",
              model: "openai/unique",
              thinking: "high",
              tools: ["read"],
            },
          ]),
        });
      });
    }

    it("distinguishes omitted default tools from an explicit empty tools array and omits role bodies", async () => {
      defineAgent("default-tools", { role: "Secret role prompt" });
      defineAgent("no-tools", { tools: [], role: "No tools role" });
      const problems = defineInvalidAgents();
      const result = await h.execute(CONTROL_TOOL, { action: "agents" });
      const structured = result.structuredContent as {
        agents: Array<Record<string, unknown>>;
        diagnostics?: string[];
      };
      const defaultEntry = structured.agents.find((agent) => agent.name === "default-tools");
      const emptyEntry = structured.agents.find((agent) => agent.name === "no-tools");
      assert.deepEqual(defaultEntry, {
        name: "default-tools",
        description: "default-tools work",
        scope: "user",
      });
      assert.ok(!("tools" in defaultEntry));
      assert.ok(!("role" in defaultEntry));
      assert.deepEqual(emptyEntry, {
        name: "no-tools",
        description: "no-tools work",
        scope: "user",
        tools: [],
      });
      assert.ok(!("role" in emptyEntry));
      assert.deepEqual(structured.diagnostics, problems);
    });

    it("explains where agent files are loaded when none exist", async () => {
      discoverAgents.mock.mockImplementation(() => []);
      const result = await h.execute(CONTROL_TOOL, { action: "agents" });
      assert.equal(
        textOf(result),
        `No agents. They are Markdown files in ${join(agentDir, "agents")} or, in a trusted project, .pi/agents/.`,
      );
      assert.deepEqual(result.details, { runs: [] });
    });

    it("shows the agent in session lists and dispatch call previews", async () => {
      await restore([spec({ id: "saved", agent: "researcher", cwd })]);
      assert.ok(
        textOf(await h.execute(CONTROL_TOOL, { action: "list" })).includes("agent researcher"),
      );
      const render = h.tools.get(SUBAGENT_TOOL)?.renderCall;
      if (!render) throw new Error("Missing dispatch renderer");
      const card = render(
        {
          runs: [
            { agent: "researcher", task: "inspect" },
            { agent: "researcher", name: "custom", task: "review" },
          ],
        },
        h.ctx.ui.theme,
        stub<Parameters<typeof render>[2]>({ ...hints }),
      );
      assert.deepEqual(
        card.render(200).map((line) => stripVTControlCharacters(line).trimEnd()),
        [
          "subagent 2 runs",
          "  researcher inspect (agent researcher)",
          "  custom review (agent researcher)",
        ],
      );
    });
  });
});
