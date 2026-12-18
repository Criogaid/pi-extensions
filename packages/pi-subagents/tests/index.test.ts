/// <reference lib="es2024.string" />

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../src/agents.js";
import * as agentDefinitions from "../src/agents.js";
import { pluginConfigPath } from "../src/generated/config.js";
import extension from "../src/index.js";
import * as modelChoices from "../src/models.js";
import {
  CONTROL_TOOL,
  MODELS_SECTION,
  RESULT_MESSAGE_TYPE,
  SESSION_ENTRY_TYPE,
  SUBAGENT_TOOL,
  THINKING_LEVELS,
  UI_KEY,
} from "../src/names.js";
import { type RunRecord, SubagentRegistry } from "../src/runner.js";
import type { NewRun, SessionSpec } from "../src/spec.js";
import { assistant, model, modelRegistry, spec, stub, usage } from "./fixtures.js";
import { sdk, sessions, trustGet } from "./sdk-mock.js";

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
  const getAllTools = vi.fn<ExtensionAPI["getAllTools"]>(() => []);
  const getThinkingLevel = vi.fn<ExtensionAPI["getThinkingLevel"]>(() => "medium");
  let activeTools = ["read", "bash", SUBAGENT_TOOL, CONTROL_TOOL];
  const setActiveTools = vi.fn<ExtensionAPI["setActiveTools"]>((names) => {
    activeTools = [...names];
  });
  const chat: string[] = [];
  const notify = vi.fn<ExtensionUIContext["notify"]>((message) => {
    chat.push(message);
  });
  const setStatus = vi.fn<ExtensionUIContext["setStatus"]>();
  const theme = stub<ExtensionUIContext["theme"]>({
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
  });
  const widgets = new Map<string, Component>();
  const setWidget = vi.fn(
    (key: string, content: string[] | Parameters<ExtensionUIContext["setWidget"]>[1]) => {
      if (typeof content === "function")
        widgets.set(key, content(stub<TUI>({ requestRender: vi.fn() }), theme));
      else widgets.delete(key);
    },
  );
  const registerMessageRenderer = vi.fn<ExtensionAPI["registerMessageRenderer"]>();
  const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
  const appendEntry = vi.fn<ExtensionAPI["appendEntry"]>();
  const branch: SessionEntry[] = [];
  const parent = new AbortController();
  const hasPendingMessages = vi.fn(() => false);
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
    executeTool: vi.fn<ExtensionToolContext["executeTool"]>(async () => {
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
      expect(tool.outputSchema).toBeDefined();
      const result = await tool.execute("call-id", params, signal, onUpdate, context);
      if (tool.outputSchema) expect(Check(tool.outputSchema, result.structuredContent)).toBe(true);
      return result;
    },
  };
}

describe("extension tools", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => {
    h = harness();
  });
  afterEach(async () => {
    try {
      await h.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  async function expectRejectedBatch(runs: NewRun[], message: string) {
    const before = await h.execute(CONTROL_TOOL, { action: "list" });
    const create = vi.spyOn(SubagentRegistry.prototype, "create");
    const start = vi.spyOn(SubagentRegistry.prototype, "start");
    const persisted = h.appendEntry.mock.calls.length;
    const opened = sdk.createAgentSession.mock.calls.length;
    const result = await h.execute(SUBAGENT_TOOL, { runs });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(message) }]);
    expect(result.details).toEqual({ runs: [] });
    expect(result.structuredContent).toMatchObject({
      error: expect.any(String),
      message: expect.stringContaining(message),
    });
    expect(create).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(opened);
    expect(h.appendEntry).toHaveBeenCalledTimes(persisted);
    expect(await h.execute(CONTROL_TOOL, { action: "list" })).toEqual(before);
  }

  function waitForRuns(launch: AgentToolResult<Details>) {
    return h.execute(CONTROL_TOOL, {
      action: "wait",
      sessions: launch.details.runs.map((run) => run.session),
    });
  }

  async function expectFinished(ids: string[]) {
    await vi.waitFor(async () => {
      const result = await h.execute(CONTROL_TOOL, { action: "list", sessions: ids });
      const text = result.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      expect(text.split("\n").filter((line) => line.includes("idle (last: done"))).toHaveLength(
        ids.length,
      );
    });
  }

  describe.each([SUBAGENT_TOOL, CONTROL_TOOL])("%s plain results", (name) => {
    it.each([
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
    }[])("renders $label with toolOutput color", ({ content, expected }) => {
      const render = h.tools.get(name)?.renderResult;
      if (!render) throw new Error("Missing result renderer");
      const fg = vi.fn<ExtensionUIContext["theme"]["fg"]>((_color, text) => text);
      const theme = stub<ExtensionUIContext["theme"]>({ fg });
      const component = render(
        { content, details: { runs: [] } },
        stub<Parameters<typeof render>[1]>({ expanded: false }),
        theme,
        stub<Parameters<typeof render>[3]>({}),
      );
      expect(component.render(160).map((line) => stripVTControlCharacters(line).trimEnd())).toEqual(
        [expected],
      );
      expect(fg).toHaveBeenCalledExactlyOnceWith("toolOutput", expected);
    });
  });

  describe.each(["peek", "wait"] as const)("%s result card", (action) => {
    it.each([false, true])(
      "shows unknown-session diagnostics alongside a run, expanded=%s",
      async (expanded) => {
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ name: "known worker", task: "Inspect the result card" }],
        });
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        const pending = h.execute(CONTROL_TOOL, {
          action,
          sessions: [launched.details.runs[0].session, "mistyped-id"],
        });
        if (action === "wait") sessions[0].finish();
        const result = await pending;
        const diagnostic = /session mistyped-id: no such session|No such session: mistyped-id\./;
        expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(diagnostic) }]);

        const render = h.tools.get(CONTROL_TOOL)?.renderResult;
        if (!render) throw new Error("Missing control result renderer");
        const card = render(
          result,
          stub<Parameters<typeof render>[1]>({ expanded }),
          h.ctx.ui.theme,
          stub<Parameters<typeof render>[3]>({}),
        );
        const text = stripVTControlCharacters(card.render(160).join("\n"));
        expect(text).toContain("known worker");
        expect(text).toMatch(diagnostic);
      },
    );
  });

  it("registers the dispatch tools and lifecycle handlers", () => {
    expect([...h.tools.keys()]).toEqual([SUBAGENT_TOOL, CONTROL_TOOL]);
    expect([...h.handlers.keys()].sort()).toEqual([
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
    expect(h.registerMessageRenderer).toHaveBeenCalledExactlyOnceWith(
      RESULT_MESSAGE_TYPE,
      expect.any(Function),
    );
  });

  it.each([
    { label: "missing runs", input: {} },
    { label: "malformed run", input: { runs: [null, { task: "wildcard", tools: ["*"] }] } },
    {
      label: "removed background with scoped MCP tools",
      input: {
        background: true,
        runs: [{ task: "direct", tools: ["mcp__a__b"] }],
      },
    },
  ])("reports all MCP reach for $label", ({ input }) => {
    expect(h.tools.get(SUBAGENT_TOOL)?.reachesTools?.(input)).toBe("all");
  });

  it("reports MCP reach using the cold scope and the live declarations", async () => {
    const saved = spec({ id: "saved-mcp", tools: ["read", "mcp__beta__*"] });
    h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
    await h.emit({ type: "session_start", reason: "startup" });
    const reach = h.tools.get(SUBAGENT_TOOL)?.reachesTools;
    expect(reach).toBeTypeOf("function");
    expect(
      reach?.({ runs: [{ task: "default" }, { task: "plain", tools: ["read", "grep"] }] }),
    ).toEqual([]);
    expect(reach?.({ runs: [{ task: "direct", tools: ["read", "mcp__alpha__ping"] }] })).toEqual([
      "mcp__alpha__ping",
    ]);
    expect(reach?.({ runs: [{ task: "continue", session: saved.id, tools: ["read"] }] })).toBe(
      "all",
    );
    expect(reach?.({ runs: [{ task: "missing", session: "missing", tools: ["*"] }] })).toEqual([]);
    expect(
      reach?.({ runs: [{ task: "space prefix", session: ` ${saved.id}`, tools: ["*"] }] }),
    ).toEqual([]);
    expect(sdk.SessionManager.open).not.toHaveBeenCalled();
    expect(reach?.({ runs: [{ task: "agent", agent: "scout" }] })).toEqual([]);
    for (const run of [
      { task: "all", tools: ["*"] },
      { task: "mcp wildcard", tools: ["mcp__*"] },
      { task: "search wildcard", tools: ["*search*"] },
      { task: "resource", tools: ["read_mcp_resource"] },
    ]) {
      expect(reach?.({ runs: [run] })).toBe("all");
    }

    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ session: saved.id, task: "continue" }],
    });
    const waiting = waitForRuns(launched);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(reach?.({ runs: [{ task: "continue", session: saved.id }] })).toEqual([]);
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
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(sdk.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ cwd }));
      sessions[0].finish(assistant());
      expect((await waiting).details.runs).toMatchObject([{ status: "done" }]);
    });
  });

  it.each([
    { label: "empty", task: "" },
    { label: "whitespace-only", task: "   \n" },
  ])("rejects a $label task before creating or starting any run", async ({ task }) => {
    await expectRejectedBatch([{ task }], "Run 1 has a blank task; say what it should do.");
  });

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

  it.each([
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
  ])(
    "rejects continuation settings ($field) before creating or starting any run",
    async ({ field, settings }) => {
      const saved = spec();
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      await expectRejectedBatch(
        [{ task: "valid new run" }, { session: saved.id, task: "continue", ...settings }],
        `Subagent session ${saved.id} keeps its own ${field}; continue it with only a task, or start a new session.`,
      );
      expect(h.appendEntry).not.toHaveBeenCalled();
    },
  );

  it("rejects an unknown session in a later item without dispatching the batch", async () => {
    await expectRejectedBatch(
      [{ task: "valid" }, { session: "missing", task: "continue" }],
      'Unknown subagent session "missing".',
    );
  });

  it.each(["+read", "-read"])(
    "rejects tools modifier %s before starting a sibling",
    async (modifier) => {
      const result = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "valid" }, { task: "invalid tools", tools: [modifier] }],
      });
      expect(result).toMatchObject({
        isError: true,
        content: [
          { type: "text", text: expect.stringMatching(/tools.*modifier.*names or "\*" patterns/) },
        ],
        details: { runs: [] },
        structuredContent: {
          error: "INVALID_ARGUMENTS",
          message: expect.stringMatching(/tools.*modifier.*names or "\*" patterns/),
        },
      });
      expect(sdk.createAgentSession).not.toHaveBeenCalled();
    },
  );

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
      expect(result).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: expect.stringContaining(
              `its session file ${file} is missing or belongs to another session`,
            ),
          },
        ],
        details: { runs: [] },
        structuredContent: {
          error: "SESSION_UNAVAILABLE",
          session: saved.id,
          message: expect.stringContaining(
            `its session file ${file} is missing or belongs to another session`,
          ),
        },
      });
      expect(sdk.createAgentSession).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a running session without starting the earlier valid new run", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "running" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    const id = launched.details.runs[0].session;
    await expectRejectedBatch(
      [{ task: "valid" }, { session: id, task: "continue" }],
      `Subagent session ${id} is already running.`,
    );
    expect(sessions[0].prompt).toHaveBeenCalledTimes(1);
    expect(sessions[0].abort).not.toHaveBeenCalled();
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

  it.each([
    { model: "missing", message: 'Unknown or unavailable model "missing".' },
    {
      model: "shared",
      message: 'Model "shared" is ambiguous: openai/shared, other/shared. Use provider/id.',
    },
  ])(
    "rejects model $model in a later item before dispatching valid items",
    async ({ model: ref, message }) => {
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
    },
  );

  it.each([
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
  ])(
    "records the clamped thinking level for $label",
    async ({ reasoning, thinking, explicit, expected }) => {
      const selected = { ...model("selected"), reasoning };
      h.ctx.modelRegistry = modelRegistry([selected]);
      h.ctx.model = explicit ? model("parent") : selected;
      h.getThinkingLevel.mockReturnValue("xhigh");
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "thinking", model: explicit ? "openai/selected" : undefined, thinking }],
      });
      expect(launched.details.runs[0]).toMatchObject({
        model: "openai/selected",
        thinking: expected,
      });
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(h.appendEntry).toHaveBeenCalledExactlyOnceWith(
        SESSION_ENTRY_TYPE,
        expect.objectContaining({ model: "openai/selected", thinking: expected }),
      );
      expect(sdk.createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: selected, thinkingLevel: expected }),
      );
    },
  );

  it.each([
    { label: "default", request: undefined, tools: ["read", "bash", "codemode", "tool_search"] },
    { label: "empty replacement", request: [], tools: [] },
    {
      label: "deduplicated replacement",
      request: ["grep", "grep", "mcp__alpha__*", SUBAGENT_TOOL, CONTROL_TOOL],
      tools: ["grep", "mcp__alpha__*"],
    },
  ])("applies $label to new sessions without inheriting MCP tools", async ({ request, tools }) => {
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
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "scope", tools: request }] });
    const waiting = waitForRuns(launched);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sdk.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [...tools, "mcp__"],
        excludeTools: [SUBAGENT_TOOL, CONTROL_TOOL],
      }),
    );
    expect(h.appendEntry).toHaveBeenCalledExactlyOnceWith(
      SESSION_ENTRY_TYPE,
      expect.objectContaining({ tools }),
    );
    sessions[0].finish(assistant());
    expect((await waiting).details.runs).toMatchObject([{ status: "done" }]);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("collects unique subagent and MCP extension paths without excluding unrelated tools", async () => {
    const start = vi.spyOn(SubagentRegistry.prototype, "start");
    h.getAllTools.mockReturnValue([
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
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(start.mock.calls[0][0].excludedExtensions).toEqual([
      "/extensions/subagent.ts",
      "/extensions/mcp.ts",
      "/extensions/beta.ts",
      "/extensions/resources.ts",
      "/extensions/templates.ts",
      "/extensions/read-resource.ts",
    ]);
    sessions[0].finish(assistant());
    expect((await waiting).details.runs).toMatchObject([{ status: "done" }]);
  });

  it.each([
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
  ])(
    "identifies builtins by provenance: $codemode and $search",
    async ({ codemode, search, disabled }) => {
      h.getAllTools.mockReturnValue([
        catalogTool("codemode", codemode),
        catalogTool("tool_search", search),
      ]);
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "provenance" }] });
      const waiting = waitForRuns(launched);
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(sdk.DefaultResourceLoader).toHaveBeenCalledWith(
        expect.objectContaining({ disabledBuiltinExtensions: disabled }),
      );
      sessions[0].finish(assistant());
      expect((await waiting).details.runs).toMatchObject([{ status: "done" }]);
    },
  );

  it("does not infer builtins from active tool names when they are absent from the catalog", async () => {
    h.setActiveTools(["codemode", "tool_search"]);
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "no builtins" }] });
    const waiting = waitForRuns(launched);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sdk.DefaultResourceLoader).toHaveBeenCalledWith(
      expect.objectContaining({ disabledBuiltinExtensions: ["codemode", "tool-search"] }),
    );
    sessions[0].finish(assistant());
    await waiting;
  });

  it("continues the same session with only a task and passes the current dispatch context", async () => {
    const start = vi.spyOn(SubagentRegistry.prototype, "start");
    const check = vi.spyOn(SubagentRegistry.prototype, "checkContinuable");
    const first = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first", name: "fixed", tools: ["read"] }],
    });
    const waiting = waitForRuns(first);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    sessions[0].finish(assistant());
    const id = first.details.runs[0].session;
    await waiting;
    const current = stub<ExtensionToolContext>({
      ...h.ctx,
      executeTool: vi.fn<ExtensionToolContext["executeTool"]>(),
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
    await vi.waitFor(() => expect(sessions[0].prompt).toHaveBeenCalledTimes(2));
    expect(start.mock.calls[0][0].parent.tools).toBe(h.ctx.tools);
    expect(check.mock.calls[0][0].parent.tools).toBe(current.tools);
    expect(start.mock.calls[1][0].parent.tools).toBe(current.tools);
    const firstDispatchId = first.details.runs[0].dispatchId;
    const continuedDispatchId = continued.details.runs[0].dispatchId;
    expect(continuedDispatchId).toBeTruthy();
    expect(continuedDispatchId).not.toBe(firstDispatchId);
    expect(start.mock.calls[1].slice(1)).toEqual([id, "second", continuedDispatchId]);
    expect(sessions[0].prompt).toHaveBeenLastCalledWith("second", {
      expandPromptTemplates: false,
      source: "extension",
    });
    sessions[0].finish(assistant());
    expect((await waitingForContinuation).details.runs).toMatchObject([
      { session: id, name: "fixed", task: "second", status: "done" },
    ]);
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);
    expect(sessions[0].setModel).not.toHaveBeenCalled();
    expect(sessions[0].setThinkingLevel).not.toHaveBeenCalled();
    expect(h.appendEntry).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["codemode", "tool-search"])(
    "rejects the entire batch when builtin %s changes before a continuation",
    async (changed) => {
      h.getAllTools.mockReturnValue([
        catalogTool("codemode", "builtin:codemode"),
        catalogTool("tool_search", "builtin:tool-search"),
      ]);
      const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }] });
      const waiting = waitForRuns(first);
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish(assistant());
      const id = first.details.runs[0].session;
      await waiting;
      h.getAllTools.mockReturnValue([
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
      expect(sessions[0].prompt).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses to open a queued restored session if its cwd loses trust after batch validation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-queued-trust-"));
    try {
      let trusted = true;
      trustGet.mockImplementation((path) => (path === cwd ? trusted : null));
      vi.spyOn(h.ctx.sessionManager, "getSessionFile").mockReturnValue("/sessions/parent.jsonl");
      const first = await h.execute(SUBAGENT_TOOL, { runs: [{ cwd, task: "save a session" }] });
      const waiting = waitForRuns(first);
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const file = sessions[0].sessionFile;
      expect(file).toBeDefined();
      sessions[0].finish(assistant());
      const id = first.details.runs[0].session;
      await waiting;
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, h.appendEntry.mock.lastCall?.[1]));
      await h.emit({ type: "session_start", reason: "resume" });

      await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: 4 }, (_, index) => ({ task: `hold slot ${index}` })),
      });
      await vi.waitFor(() => {
        expect(
          sessions.slice(1).filter((session) => session.prompt.mock.calls.length),
        ).toHaveLength(4);
      });
      const queued = await h.execute(SUBAGENT_TOOL, {
        runs: [{ session: id, task: "continue after slot frees" }],
      });
      expect(queued.details.runs).toMatchObject([{ session: id, status: "queued" }]);

      trusted = false;
      sessions[1].finish();
      await vi.waitFor(async () => {
        const peek = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
        expect(peek.content).toEqual([{ type: "text", text: expect.stringMatching(/: failed\b/) }]);
      });
      const result = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
      expect(result.details.runs).toMatchObject([
        {
          session: id,
          status: "failed",
          error: expect.stringContaining("settings that have changed"),
        },
      ]);
      expect(sdk.SessionManager.open).not.toHaveBeenCalledWith(file);
      const prompts = sessions
        .slice(1)
        .filter((session) => session.sessionFile === file)
        .flatMap((session) => session.prompt.mock.calls);
      expect(prompts).toHaveLength(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("renders the model, thinking and current activity on two widget lines", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "track widget", name: "worker", model: "unique", thinking: "high" }],
    });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const widget = h.widget;
    if (!widget) throw new Error("Expected a background widget");
    const initial = widget.render(240);
    expect(initial).toHaveLength(2);
    expect(initial[0]).toContain(`worker · ${launched.details.runs[0].session} · unique (high)`);
    expect(initial[0]).not.toContain("openai/");
    expect(initial[1]).toBe("  starting");

    sessions[0].endTurn(assistant({ provider: "anthropic", model: "reported-model" }));
    const updated = widget.render(240);
    expect(updated).toHaveLength(2);
    expect(updated[0]).toContain("reported-model (high) · 1 turn · $10.00 · ctx:100");
    expect(updated[0]).not.toContain("unique");
    expect(updated[1]).toBe("  Task complete");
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
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(4),
    );
    const widget = h.widget;
    if (!widget) throw new Error("Expected a background widget");
    const initial = widget.render(240);
    expect(initial).toHaveLength(10);
    for (let index = 0; index < 5; index++) {
      expect(initial[index * 2]).toContain(launched.details.runs[index].session);
      expect(initial[index * 2 + 1]).toBe(index === 4 ? "  queued" : "  starting");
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
    expect(updated[1]).toContain("  read /workspace/source.ts:2-4");
    expect(updated[3]).toMatch(/^ {2}Current activity /);
    for (const width of [12, 40, 80]) {
      const lines = widget.render(width);
      expect(lines).toHaveLength(10);
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
    await h.execute(CONTROL_TOOL, { action: "stop" });
  });

  it.each(["\n", "\r\n", "\t\r\n"])(
    "keeps multiline bash activity on one widget row for separator %j",
    async (separator) => {
      await h.emit({ type: "session_start", reason: "startup" });
      await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "inspect changes", name: "first" },
          { task: "review changes", name: "second" },
        ],
      });
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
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
      expect(h.setWidget).toHaveBeenCalledWith(UI_KEY, expect.any(Function), {
        placement: "belowEditor",
      });
      expect(widget.render(80)[1]).toBe("  $ rm -- a.ts git status --short");
      for (const width of [12, 40, 80]) {
        const lines = widget.render(width);
        expect(lines).toHaveLength(4);
        for (const line of lines) {
          expect(line).not.toMatch(/[\t\r\n]/);
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        expect(lines[0]).toMatch(/^⏳ first/);
        expect(lines[2]).toMatch(/^⏳ second/);
      }
      await h.execute(CONTROL_TOOL, { action: "stop" });
    },
  );

  it("reports text cut short by the output token limit as partial output", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "Inspect the changes" }] });
    const waiting = waitForRuns(launched);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const output = "I found an issue in";
    sessions[0].finish(
      assistant({ stopReason: "length", content: [{ type: "text", text: output }] }),
    );

    const result = await waiting;
    const [{ session, dispatchId }] = launched.details.runs;
    expect(result.details.runs).toMatchObject([{ status: "failed", output }]);
    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining(
          `[output ${session} ${dispatchId} — partial, not final]\n${output}`,
        ),
      },
    ]);
    expect(result.structuredContent).toEqual({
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

  it.each([
    { expanded: false, outputPad: 0, count: 1 },
    { expanded: false, outputPad: 4, count: 2 },
    { expanded: true, outputPad: 0, count: 2 },
    { expanded: true, outputPad: 4, count: 1 },
  ])(
    "renders $count background results with expanded=$expanded and outputPad=$outputPad",
    async (options) => {
      const task = "Inspect renderer wiring";
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: options.count }, (_, index) => ({
          task,
          name: `worker-${index}`,
        })),
      });
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(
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
      expect(h.sendMessage).toHaveBeenCalledTimes(1);

      initTheme("dark", false);
      const [, render] = h.registerMessageRenderer.mock.calls[0];
      const renderOptions = { ...options, keyText: () => "", keyHint: () => "" };
      const card = render(
        { ...h.sendMessage.mock.calls[0][0], role: "custom", timestamp: 0 },
        renderOptions,
        h.ctx.ui.theme,
      );
      if (!card) throw new Error("Expected a background result card");
      const lines = card.render(160).map((line) => stripVTControlCharacters(line).trimEnd());
      const text = lines.join("\n");
      for (let index = 0; index < options.count; index++) {
        expect(lines.find((line) => line.includes(`worker-${index}`))?.match(/^ */)?.[0]).toBe(
          " ".repeat(options.outputPad),
        );
        expect(text).toContain(`First line ${index}`);
      }
      expect(text.includes(task)).toBe(options.expanded);
      expect(text.includes("Expanded detail")).toBe(options.expanded);
    },
  );

  it.each([false, true])(
    "returns no background result card without details, expanded=%s",
    (expanded) => {
      const [, render] = h.registerMessageRenderer.mock.calls[0];
      const renderOptions = { expanded, outputPad: 4, keyText: () => "", keyHint: () => "" };
      expect(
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
      ).toBeUndefined();
    },
  );

  it("returns a startup receipt before completing any run", async () => {
    vi.useFakeTimers();
    const { promise: opening, resolve: release } = Promise.withResolvers<void>();
    const create = sdk.createAgentSession.getMockImplementation();
    if (!create) throw new Error("Missing createAgentSession mock implementation");
    sdk.createAgentSession.mockImplementationOnce(async (options) => {
      await opening;
      return create(options);
    });
    const parent = new AbortController();
    const onUpdate = vi.fn();
    const returned = vi.fn<(result: AgentToolResult<Details>) => void>();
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
      await vi.advanceTimersByTimeAsync(0);
      expect(returned).toHaveBeenCalledTimes(1);
      expect(sdk.createAgentSession).toHaveBeenCalledTimes(2);
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(1);
    } finally {
      release();
    }
    const receipt = await launching;
    expect(receipt.details.runs).toHaveLength(2);
    const [alpha, beta] = receipt.details.runs;
    expect(alpha.session).not.toBe(beta.session);
    expect(alpha.dispatchId).toBeTruthy();
    expect(alpha.dispatchId).toBe(beta.dispatchId);
    expect(receipt.content).toEqual([
      {
        type: "text",
        text: `Started 2 background runs (dispatchId ${alpha.dispatchId})\n- alpha: session ${alpha.session}\n- beta: session ${beta.session}\n\nUnclaimed results arrive together when you end your turn. Use subagent_control to wait early.`,
      },
    ]);
    expect(receipt.structuredContent).toEqual({
      dispatchId: alpha.dispatchId,
      sessions: [alpha.session, beta.session],
    });
    expect(receipt.usage).toBeUndefined();
    for (const run of [alpha, beta]) {
      expect(run.output).toBe("");
      expect(["queued", "running"]).toContain(run.status);
      expect(run).not.toHaveProperty("background");
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2);
    expect(h.sendMessage).not.toHaveBeenCalled();

    parent.abort();
    const waiting = waitForRuns(receipt);
    for (const session of sessions) {
      expect(session.abort).not.toHaveBeenCalled();
      session.finish(assistant());
    }
    const finished = await waiting;
    expect(finished.details.runs).toMatchObject(
      [alpha, beta].map(({ session }) => ({ session, status: "done", output: "Task complete" })),
    );
    for (const run of finished.details.runs) expect(run).not.toHaveProperty("background");
    expect(finished.usage).toEqual(usage(2));
    expect(onUpdate).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("rejects a pre-aborted launch before creating or starting any run", async () => {
    const create = vi.spyOn(SubagentRegistry.prototype, "create");
    const start = vi.spyOn(SubagentRegistry.prototype, "start");
    const parent = new AbortController();
    const reason = new Error("Dispatch was cancelled");
    parent.abort(reason);

    await expect(
      h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }, { task: "second" }] }, parent.signal),
    ).rejects.toBe(reason);
    expect(create).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("waits for cleanup when stopping running and queued sessions together", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: Array.from({ length: 5 }, (_, index) => ({ task: `worker ${index + 1}` })),
    });
    const ids = launched.details.runs.map((run) => run.session);
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(4),
    );
    const returned = vi.fn();
    sessions[0].abort.mockImplementationOnce(async () => {});
    const stopping = h.execute(CONTROL_TOOL, { action: "stop", sessions: ids });
    void stopping.then(returned);
    try {
      await vi.waitFor(() => {
        for (const session of sessions) expect(session.abort).toHaveBeenCalledTimes(1);
      });
      expect(returned).not.toHaveBeenCalled();
    } finally {
      sessions[0].finish();
    }
    const result = await stopping;
    expect(result.details.runs).toMatchObject(
      ids.map((session) => ({ session, status: "aborted" })),
    );
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(4);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("leaves a result for follow-up when wait times out during input cleanup", async () => {
    vi.useFakeTimers();
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "work" }] });
    const [{ session: id }] = launched.details.runs;
    await vi.advanceTimersByTimeAsync(0);
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [id], timeout: 5 });
    const { promise: input, resolve: release } = Promise.withResolvers<void>();
    sessions[0].steer.mockImplementationOnce(async () => {
      await input;
      return "queued";
    });
    const steering = h.execute(CONTROL_TOOL, {
      action: "steer",
      sessions: [id],
      message: "late input",
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions[0].steer).toHaveBeenCalledTimes(1);
      sessions[0].finish(assistant());
      await vi.advanceTimersByTimeAsync(0);
      const duringCleanup = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
      expect(duringCleanup.details.runs).toMatchObject([{ session: id, status: "done" }]);
      await vi.advanceTimersByTimeAsync(5000);
      const result = await waiting;
      expect(result.content).toMatchObject([
        { type: "text", text: expect.stringContaining("wait (timeout: Waited 5s; 1 run") },
      ]);
      expect(result.details.runs).toEqual([]);
      expect(result.usage).toEqual(usage(0));
      expect(h.sendMessage).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect(await steering).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: `Not running: ${id}. Continue a finished session with subagent.` },
      ],
      structuredContent: {
        error: "NO_RUNNING_SUBAGENTS",
        skipped: [id],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        details: { runs: [expect.objectContaining({ session: id, status: "done" })] },
      }),
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  it("delivers an unclaimed background result as a follow-up", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "background task", name: "worker" }],
    });
    expect(launched.usage).toBeUndefined();
    expect(launched.details.runs[0].status).not.toBe("done");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].finish(assistant());
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.sendMessage).toHaveBeenCalledWith(
      {
        customType: RESULT_MESSAGE_TYPE,
        display: true,
        content: `Background subagent finished.\n\n### worker (session ${launched.details.runs[0].session}, dispatchId ${launched.details.runs[0].dispatchId}): done\n\nTask complete`,
        details: {
          runs: [
            expect.objectContaining({
              session: launched.details.runs[0].session,
              status: "done",
              usage: expect.objectContaining(usage()),
            }),
          ],
        },
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
    expect(launched.details.runs[0].output).toBe("");
  });

  it("collects outstanding work across dispatches once, without claiming its usage", async () => {
    await h.emit({ type: "agent_start" });
    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "early" }, { task: "later" }] });
    const second = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "last" }] });
    const ids = [...first.details.runs, ...second.details.runs].map(({ session }) => session);
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(3),
    );

    sessions[0].finish(assistant());
    await expectFinished([ids[0]]);
    const resumed = vi.fn();
    const joining = h.emit(turnEnd()).then(resumed);
    sessions[1].finish(assistant());
    await expectFinished(ids.slice(0, 2));
    expect(resumed).not.toHaveBeenCalled();
    sessions[2].finish(assistant());
    await joining;

    expect(await h.emit(beforeSettle())).toMatchObject({
      entries: [
        { customType: RESULT_MESSAGE_TYPE, details: { runs: ids.map((session) => ({ session })) } },
      ],
      continue: true,
    });
    expect(await h.emit(beforeSettle())).toBeUndefined();
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect((await waitForRuns(second)).usage).toEqual(usage());
    expect((await waitForRuns(second)).usage).toEqual(usage(0));
  });

  it("lets the parent continue for tools, queued input and extensions and exit on failure", async () => {
    await h.emit({ type: "agent_start" });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "in progress" }] });
    const tool = stub<TurnEndEvent["toolResults"][number]>({ role: "toolResult" });
    await h.emit(turnEnd({ toolResults: [tool] }));
    await h.emit(turnEnd({ continue: true }));
    await h.emit(turnEnd({ outcome: "aborted" }));
    await h.emit(turnEnd({ outcome: "error" }));
    h.hasPendingMessages.mockReturnValueOnce(true);
    await h.emit(turnEnd());
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("releases the parent on input so it can claim a result before the next automatic delivery", async () => {
    await h.emit({ type: "agent_start" });
    const launch = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "A" }, { task: "B" }] });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const joining = h.emit(turnEnd());
    await h.emit({
      type: "input",
      text: "Use A first",
      source: "interactive",
      streamingBehavior: "steer",
    });
    h.hasPendingMessages.mockReturnValueOnce(true);
    await joining;
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", until: "any" });
    sessions[0].finish(assistant());
    expect((await waiting).details.runs).toMatchObject([
      { session: launch.details.runs[0].session },
    ]);
    const next = h.emit(turnEnd());
    sessions[1].finish(assistant());
    await next;
    expect(await h.emit(beforeSettle())).toMatchObject({
      entries: [{ details: { runs: [{ session: launch.details.runs[1].session }] } }],
    });
  });

  it("keeps waiting after intercepted input and notices delayed queueing on child activity", async () => {
    await h.emit({ type: "agent_start" });
    const launch = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const resumed = vi.fn();
    const joining = h.emit(turnEnd()).then(resumed);
    const input = { type: "input", source: "interactive", streamingBehavior: "followUp" } as const;
    await h.emit({ ...input, text: "Handled by another extension" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resumed).not.toHaveBeenCalled();
    sessions[0].finish(assistant());
    await expectFinished([launch.details.runs[0].session]);
    expect(resumed).not.toHaveBeenCalled();

    await h.emit({ ...input, text: "Slow input hook" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resumed).not.toHaveBeenCalled();
    h.hasPendingMessages.mockReturnValueOnce(true);
    sessions[1].emit({
      type: "tool_execution_start",
      toolCallId: "call",
      toolName: "read",
      args: {},
    });
    await joining;
    expect(sessions[1].abort).not.toHaveBeenCalled();
  });

  it("releases the parent on Esc and records a late result without waking it", async () => {
    await h.emit({ type: "agent_start" });
    const launch = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "keep working" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const joining = h.emit(turnEnd());
    h.parent.abort();
    await joining;
    await h.emit({ type: "agent_settled", aborted: true });
    expect(sessions[0].abort).not.toHaveBeenCalled();
    sessions[0].finish(assistant());
    await expectFinished([launch.details.runs[0].session]);
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ customType: RESULT_MESSAGE_TYPE }),
      { deliverAs: "followUp", triggerTurn: false },
    );
  });

  it("releases a turn on branch replacement without delivering the retiring run to the new branch", async () => {
    await h.emit({ type: "agent_start" });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const joining = h.emit(turnEnd());
    await h.emit({ type: "session_tree", oldLeafId: "old", newLeafId: "new" });
    await joining;
    expect(await h.emit(beforeSettle())).toBeUndefined();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("batches two completed background runs at the busy agent's settlement boundary", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "first", name: "alpha" },
        { task: "second", name: "beta" },
      ],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    sessions[0].finish(assistant({ content: [{ type: "text", text: "A result" }] }));
    await expectFinished([ids[0]]);
    sessions[1].finish(assistant({ content: [{ type: "text", text: "B result" }] }));
    await expectFinished(ids);
    expect(h.sendMessage).not.toHaveBeenCalled();
    const dispatchId = launched.details.runs[0].dispatchId;
    expect(await h.emit(beforeSettle())).toEqual({
      entries: [
        {
          type: "custom_message",
          customType: RESULT_MESSAGE_TYPE,
          display: true,
          content: `Background subagents finished.\n\n### alpha (session ${ids[0]}, dispatchId ${dispatchId}): done\n\nA result\n\n---\n\n### beta (session ${ids[1]}, dispatchId ${dispatchId}): done\n\nB result`,
          details: {
            runs: [
              expect.objectContaining({ session: ids[0], output: "A result" }),
              expect.objectContaining({ session: ids[1], output: "B result" }),
            ],
          },
        },
      ],
      continue: true,
    });
    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("preserves earlier extensions' settlement entries before the background result", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "background work" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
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
    expect(await h.emit(event)).toEqual({
      entries: [
        earlierEntry,
        expect.objectContaining({
          type: "custom_message",
          customType: RESULT_MESSAGE_TYPE,
          details: { runs: [expect.objectContaining({ session: id, status: "done" })] },
        }),
      ],
      continue: true,
    });
  });

  it("holds a background completion arriving after before_agent_start so wait can claim it", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "background work" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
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
    expect(h.sendMessage).not.toHaveBeenCalled();
    await h.emit({ type: "agent_start" });
    const waited = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
    expect(waited.details.runs).toMatchObject([{ session: id, status: "done" }]);
    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("treats an immediate follow-up as a busy agent until settlement", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    sessions[0].finish(assistant());
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
    sessions[1].finish(assistant());
    await expectFinished(ids);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).toHaveBeenCalledTimes(2);
    expect(h.sendMessage.mock.calls[1]).toEqual([
      expect.objectContaining({
        details: { runs: [expect.objectContaining({ session: ids[1] })] },
      }),
      { deliverAs: "followUp", triggerTurn: true },
    ]);
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("delivers pending results with a follow-up turn after an error", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "pending delivery" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].finish(assistant());
    const id = launched.details.runs[0].session;
    await expectFinished([id]);
    expect(await h.emit(beforeSettle("error"))).toBeUndefined();
    expect(h.sendMessage).not.toHaveBeenCalled();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ details: { runs: [expect.objectContaining({ session: id })] } }),
      { deliverAs: "followUp", triggerTurn: true },
    );
    expect(await h.emit(beforeSettle())).toBeUndefined();
  });

  it.each([
    { type: "session_start", reason: "resume" },
    { type: "session_tree", oldLeafId: "old", newLeafId: "new" },
  ] satisfies HarnessEvent[])(
    "delivers pending results without a turn after Esc before $type",
    async (event) => {
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "pending delivery" }] });
      const id = launched.details.runs[0].session;
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish(assistant());
      await expectFinished([id]);
      expect(await h.emit(beforeSettle("aborted"))).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();

      await h.emit({ type: "agent_settled", aborted: true });
      expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          customType: RESULT_MESSAGE_TYPE,
          details: { runs: [expect.objectContaining({ session: id })] },
        }),
        { deliverAs: "followUp", triggerTurn: false },
      );
      expect((await h.execute(CONTROL_TOOL, { action: "wait" })).details.runs).toEqual([]);

      await h.emit(event);
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { interrupted: false, explicit: true },
    { interrupted: true, explicit: true },
    { interrupted: true, explicit: false },
  ])(
    "removes returned runs from pending delivery after wait, interrupted=$interrupted explicit=$explicit",
    async ({ interrupted, explicit }) => {
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "already finished" }, { task: "still running" }],
      });
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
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
      expect(result.details.runs).toMatchObject([
        { session: ids[0], status: "done", output: "First result" },
      ]);
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("First result") },
      ]);
      expect(result.usage).toEqual(usage());
      if (interrupted) {
        expect(result.content[0]).toMatchObject({
          type: "text",
          text: expect.stringContaining(
            "wait (interrupted: Stopped waiting; 1 run(s) continue in the background)",
          ),
        });
        expect(result.structuredContent).toMatchObject({
          reason: "interrupted",
          runs: [
            { session: ids[0], status: "done", output: "First result" },
            { session: ids[1], status: "running" },
          ],
        });
        expect(sessions[1].abort).not.toHaveBeenCalled();
        expect(
          (await h.execute(CONTROL_TOOL, { action: "peek", sessions: [ids[1]] })).details.runs,
        ).toMatchObject([{ session: ids[1], status: "running" }]);
      }
      expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[0]] })).usage).toEqual(
        usage(0),
      );
      expect(await h.emit(beforeSettle())).toBeUndefined();
      await h.emit({ type: "agent_settled", aborted: false });
      expect(h.sendMessage).not.toHaveBeenCalled();

      await h.emit({ type: "agent_start" });
      sessions[1].finish(assistant());
      await expectFinished(ids);
      expect(await h.emit(beforeSettle())).toMatchObject({
        entries: [{ details: { runs: [expect.objectContaining({ session: ids[1] })] } }],
        continue: true,
      });
      await h.emit({ type: "agent_settled", aborted: false });
      expect(h.sendMessage).not.toHaveBeenCalled();
    },
  );

  it("removes pending results by run identity when the same session runs again", async () => {
    await h.emit({ type: "agent_start" });
    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    const id = first.details.runs[0].session;
    sessions[0].finish(assistant({ content: [{ type: "text", text: "First result" }] }));
    await expectFinished([id]);
    await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: "second" }] });
    await vi.waitFor(() => expect(sessions[0].prompt).toHaveBeenCalledTimes(2));
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
    sessions[0].finish(assistant({ content: [{ type: "text", text: "Second result" }] }));
    expect((await waiting).details.runs).toMatchObject([{ session: id, output: "Second result" }]);
    expect(await h.emit(beforeSettle())).toMatchObject({
      entries: [
        { details: { runs: [expect.objectContaining({ session: id, output: "First result" })] } },
      ],
      continue: true,
    });
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { type: "session_start", reason: "fork" },
    { type: "session_tree", oldLeafId: "old", newLeafId: "new" },
  ] satisfies HarnessEvent[])(
    "discards pending results and resets busy state on $type",
    async (event) => {
      await h.emit({ type: "agent_start" });
      const old = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish(assistant());
      await expectFinished(old.details.runs.map((run) => run.session));
      await h.emit(event);
      expect(await h.emit(beforeSettle())).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
      const fresh = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "new branch" }] });
      await vi.waitFor(() => expect(sessions[1]?.prompt).toHaveBeenCalled());
      sessions[1].finish(assistant());
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
      expect(h.sendMessage.mock.calls[0][0].details).toEqual({
        runs: [expect.objectContaining({ session: fresh.details.runs[0].session })],
      });
      await h.emit({ type: "agent_settled", aborted: false });
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it("wait claims only the selected run and suppresses its follow-up", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "claimed" }, { task: "unclaimed" }],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(2),
    );
    const claimedId = launched.details.runs[0].session;
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [claimedId] });
    sessions[0].finish(assistant());
    const result = await waiting;
    expect(result.details.runs).toMatchObject([{ session: claimedId, status: "done" }]);
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
    sessions[1].finish(assistant());
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.sendMessage.mock.calls[0][0].details).toMatchObject({
      runs: [{ session: launched.details.runs[1].session }],
    });
  });

  it("times out a wait after the requested seconds without aborting either running session", async () => {
    vi.useFakeTimers();
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "work" }, { task: "review" }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2);
    const ids = launched.details.runs.map((run) => run.session);
    const dispatchId = launched.details.runs[0].dispatchId;
    const returned = vi.fn();
    const waiting = h
      .execute(CONTROL_TOOL, { action: "wait", sessions: ids, timeout: 5 })
      .then(returned);
    await vi.advanceTimersByTimeAsync(4999);
    expect(returned).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(returned).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: [
          {
            type: "text",
            text: expect.stringContaining(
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
    );
    expect(
      (await h.execute(CONTROL_TOOL, { action: "peek", sessions: ids })).details.runs,
    ).toMatchObject(ids.map((session) => ({ session, status: "running" })));
    for (const session of sessions) expect(session.abort).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("returns finished results at timeout and delivers only the remaining run as a follow-up", async () => {
    vi.useFakeTimers();
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "first", name: "finished" },
        { task: "second", name: "running" },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2);
    const ids = launched.details.runs.map((run) => run.session);
    const dispatchId = launched.details.runs[0].dispatchId;
    sessions[0].finish(assistant({ content: [{ type: "text", text: "A result" }] }));
    await vi.advanceTimersByTimeAsync(0);
    await expectFinished([ids[0]]);
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids, timeout: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await waiting;
    expect(result.content).toEqual([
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
    expect(result.details.runs).toMatchObject([
      { session: ids[0], status: "done", output: "A result" },
    ]);
    expect(result.usage).toEqual(usage());
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[0]] })).usage).toEqual(
      usage(0),
    );
    expect(sessions[1].abort).not.toHaveBeenCalled();
    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();

    sessions[1].finish(assistant({ content: [{ type: "text", text: "B result" }] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customType: RESULT_MESSAGE_TYPE,
        content: expect.stringContaining("B result"),
        details: {
          runs: [expect.objectContaining({ session: ids[1], status: "done", output: "B result" })],
        },
      }),
      { deliverAs: "followUp", triggerTurn: true },
    );
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.details.runs).toHaveLength(1);
  });

  it("clears the timeout when all targeted runs finish first and returns no timeout note", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const ids = launched.details.runs.map((run) => run.session);
    vi.useFakeTimers();
    const returned = vi.fn();
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids, timeout: 5 });
    void waiting.then(returned);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    sessions[0].finish(assistant());
    await vi.advanceTimersByTimeAsync(0);
    expect(returned).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    sessions[1].finish(assistant());
    await vi.advanceTimersByTimeAsync(0);
    const result = await waiting;
    expect(result.details.runs).toMatchObject(ids.map((id) => ({ session: id, status: "done" })));
    expect(result.content).toEqual([{ type: "text", text: expect.not.stringContaining("Waited") }]);
    expect(result.usage).toEqual(usage(2));
    expect(vi.getTimerCount()).toBe(0);
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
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
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(3),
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

    expect(result.details.runs).toMatchObject([
      { session: fastId, status: "done", output: "Scout findings" },
    ]);
    expect(result.usage).toEqual(usage());
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).toContain("wait (any)");
    expect(text).toContain(`- scout (session ${fastId}, dispatchId ${dispatchId}) done`);
    expect(text).toContain(`- worker (session ${slowId}, dispatchId ${dispatchId}) running`);
    expect(text).toContain(`- reviewer (session ${reviewId}, dispatchId ${dispatchId}) running`);
    expect(text).toContain('bash {"command":"npm test"} (running for');
    expect(text).toContain(`[output ${fastId} ${dispatchId}]\nScout findings`);
    expect(sessions[1].abort).not.toHaveBeenCalled();

    // The unfinished run is still delivered later via follow-up or a subsequent wait.
    expect(await h.emit(beforeSettle())).toBeUndefined();
    sessions[1].finish(
      assistant({ content: [{ type: "text", text: "Worker complete" }], usage: usage(3) }),
    );
    await expectFinished([slowId]);
    expect(await h.emit(beforeSettle())).toMatchObject({
      entries: [
        {
          details: {
            runs: [expect.objectContaining({ session: slowId, output: "Worker complete" })],
          },
        },
      ],
      continue: true,
    });
  });

  it("waits for the next result when repeating until='any' with the same sessions", async () => {
    vi.useFakeTimers();
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2);
    const ids = launched.details.runs.map((run) => run.session);
    const params = { action: "wait", sessions: ids, until: "any" };

    const firstWait = h.execute(CONTROL_TOOL, params);
    sessions[0].finish(assistant({ content: [{ type: "text", text: "First result" }] }));
    const first = await firstWait;
    expect(first.details.runs).toMatchObject([
      { session: ids[0], status: "done", output: "First result" },
    ]);
    expect(first.content).toEqual([
      { type: "text", text: expect.stringContaining("First result") },
    ]);
    expect(first.usage).toEqual(usage());

    const returned = vi.fn();
    const secondWait = h.execute(CONTROL_TOOL, params);
    void secondWait.then(returned);
    await vi.advanceTimersByTimeAsync(0);
    expect(
      returned,
      "the second wait must stay pending until the other run finishes",
    ).not.toHaveBeenCalled();

    sessions[1].finish(
      assistant({ content: [{ type: "text", text: "Second result" }], usage: usage(2) }),
    );
    const second = await secondWait;
    expect(second.details.runs).toMatchObject([
      { session: ids[1], status: "done", output: "Second result" },
    ]);
    const text = second.content[0].type === "text" ? second.content[0].text : "";
    expect(text).toContain("Second result");
    expect(text).not.toContain("First result");
    expect(second.usage).toEqual(usage(2));

    const replay = await h.execute(CONTROL_TOOL, params);
    expect(replay.details.runs).toMatchObject([
      { session: ids[0], status: "done", output: "First result" },
      { session: ids[1], status: "done", output: "Second result" },
    ]);
    const replayText = replay.content[0].type === "text" ? replay.content[0].text : "";
    expect(replayText).toContain("First result");
    expect(replayText).toContain("Second result");
    expect(replay.usage).toEqual(usage(0));
    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("includes undelivered finished runs when wait omits sessions", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "fast task", name: "fast" },
        { task: "slow task", name: "slow" },
      ],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const [fastId, slowId] = launched.details.runs.map((run) => run.session);

    sessions[0].finish(
      assistant({ content: [{ type: "text", text: "Fast finished while busy" }] }),
    );
    await expectFinished([fastId]);

    // until: "any" with no sessions immediately returns the undelivered finished run + slow's progress.
    const first = await h.execute(CONTROL_TOOL, { action: "wait", until: "any" });
    expect(first.details.runs).toMatchObject([
      { session: fastId, status: "done", output: "Fast finished while busy" },
    ]);
    expect(first.usage).toEqual(usage());
    expect(first.content[0].type === "text" ? first.content[0].text : "").toContain(
      `- slow (session ${slowId}, dispatchId ${launched.details.runs[1].dispatchId}) `,
    );

    // When slow also finishes while busy, default wait() drains it instead of reporting "No running subagents."
    sessions[1].finish(
      assistant({ content: [{ type: "text", text: "Slow finished while busy" }], usage: usage(2) }),
    );
    await expectFinished([slowId]);
    const second = await h.execute(CONTROL_TOOL, { action: "wait" });
    expect(second.details.runs).toMatchObject([
      { session: slowId, status: "done", output: "Slow finished while busy" },
    ]);
    expect(second.usage).toEqual(usage(2));

    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("ignores until='any' when stopping multiple running sessions", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    const ids = launched.details.runs.map((run) => run.session);

    sessions[1].abort.mockImplementationOnce(async () => {});
    const stopping = h.execute(CONTROL_TOOL, { action: "stop", until: "any" });
    await vi.waitFor(() => expect(sessions[0].abort).toHaveBeenCalledTimes(1));
    expect(sessions[1].abort).toHaveBeenCalledTimes(1);
    sessions[1].finish();
    const stopped = await stopping;
    expect(stopped.details.runs.map((run) => run.session)).toEqual(ids);
    expect(stopped.details.runs.every((run) => run.status === "aborted")).toBe(true);
  });

  it.each([undefined, 5])(
    "releases claims when waiting is interrupted without aborting background work, timeout=%s",
    async (timeout) => {
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "work" }] });
      const [{ session, dispatchId }] = launched.details.runs;
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      vi.useFakeTimers();
      const controller = new AbortController();
      const waiting = h.execute(CONTROL_TOOL, { action: "wait", timeout }, controller.signal);
      controller.abort();
      const result = await waiting;
      expect(result.details.runs).toEqual([]);
      expect(result.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining(
            `wait (interrupted: Stopped waiting; 1 run(s) continue in the background)\n- work (session ${session}, dispatchId ${dispatchId}) running`,
          ),
        },
      ]);
      expect(sessions[0].abort).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      sessions[0].finish(assistant());
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps another wait on the same run claimed after one waiter cancels", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "shared" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const ids = launched.details.runs.map((run) => run.session);
    const controller = new AbortController();
    const cancelled = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids }, controller.signal);
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids });
    controller.abort();
    const interrupted = await cancelled;
    expect(interrupted.details.runs).toEqual([]);
    expect(interrupted.usage).toEqual(usage(0));
    expect(sessions[0].abort).not.toHaveBeenCalled();
    sessions[0].finish(assistant());
    const result = await waiting;
    expect(result.details.runs).toMatchObject([{ session: ids[0], status: "done" }]);
    expect(result.usage).toEqual(usage());
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage).toEqual(
      usage(0),
    );
    expect(interrupted.details.runs).toEqual([]);
  });

  it("releases only the cancelled wait's target for follow-up delivery", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "cancelled wait" }, { task: "retained wait" }],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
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
    expect((await cancelled).usage).toEqual(usage(0));
    for (const session of sessions) expect(session.abort).not.toHaveBeenCalled();
    sessions[0].finish(assistant());
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.sendMessage.mock.calls[0][0].details).toMatchObject({ runs: [{ session: ids[0] }] });
    sessions[1].finish(assistant({ usage: usage(2) }));
    const result = await waiting;
    expect(result.details.runs).toMatchObject([{ session: ids[1], status: "done" }]);
    expect(result.usage).toEqual(usage(2));
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage).toEqual(
      usage(),
    );
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage).toEqual(
      usage(0),
    );
  });

  it("deduplicates repeated session ids in waits and their usage", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "once" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const id = launched.details.runs[0].session;
    const waiting = h.execute(CONTROL_TOOL, { action: "wait", sessions: [id, id, id] });
    sessions[0].finish(assistant());
    const result = await waiting;
    expect(result.details.runs).toHaveLength(1);
    expect(result.details.runs[0]).toMatchObject({ session: id, status: "done" });
    expect(result.usage).toEqual(usage());
    const repeated = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id, id] });
    expect(repeated.details.runs).toHaveLength(1);
    expect(repeated.usage).toEqual(usage(0));
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("returns mixed finished and active targets in request order, with each unknown id named once", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }, { task: "third" }],
    });
    const [first, second, third] = launched.details.runs.map((run) => run.session);
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(3),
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
    expect(result.details.runs.map((run) => run.session)).toEqual([third, second, first]);
    const dispatchId = launched.details.runs[0].dispatchId;
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text.split("\n\n")[0]).toBe(
      [
        "wait",
        `- third (session ${third}, dispatchId ${dispatchId}) done`,
        "- session missing: no such session",
        `- second (session ${second}, dispatchId ${dispatchId}) done`,
        `- first (session ${first}, dispatchId ${dispatchId}) done`,
      ].join("\n"),
    );
    expect(text.match(/session missing: no such session/g)).toHaveLength(1);
    expect(result.structuredContent).toEqual({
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
    expect(await h.emit(beforeSettle())).toBeUndefined();
    await h.emit({ type: "agent_settled", aborted: false });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("returns only published targets when a control wait enters already interrupted", async () => {
    await h.emit({ type: "agent_start" });
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "live" }, { task: "published" }],
    });
    const [live, published] = launched.details.runs.map((run) => run.session);
    await vi.waitFor(() =>
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2),
    );
    sessions[1].finish(assistant());
    await expectFinished([published]);
    const result = await h.execute(
      CONTROL_TOOL,
      { action: "wait", sessions: [live, published] },
      AbortSignal.abort(),
    );
    expect(result.details.runs.map((run) => run.session)).toEqual([published]);
    expect(result.usage).toEqual(usage());
    expect(sessions[0].abort).not.toHaveBeenCalled();
    const complete = await h.execute(
      CONTROL_TOOL,
      { action: "wait", sessions: [published] },
      AbortSignal.abort(),
    );
    expect(complete.content).toMatchObject([
      { type: "text", text: expect.not.stringContaining("Stopped waiting") },
    ]);
  });

  it("returns completed results once when a multi-run wait is interrupted", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [
        { task: "task A", name: "finished-A" },
        { task: "task B", name: "pending-B" },
      ],
    });
    await vi.waitFor(() =>
      expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(2),
    );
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
    await vi.waitFor(async () => {
      const listed = await h.execute(CONTROL_TOOL, { action: "list", sessions: [ids[0]] });
      expect(listed.content).toEqual([
        { type: "text", text: expect.stringContaining("idle (last: done") },
      ]);
    });
    expect(h.sendMessage).not.toHaveBeenCalled();
    controller.abort();
    const interrupted = await waiting;
    const dispatchId = launched.details.runs[0].dispatchId;
    const text = interrupted.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    expect(text).toContain(
      "wait (interrupted: Stopped waiting; 1 run(s) continue in the background)",
    );
    expect(text).toContain(`- finished-A (session ${ids[0]}, dispatchId ${dispatchId}) done`);
    expect(text).toContain(`- pending-B (session ${ids[1]}, dispatchId ${dispatchId}) running`);
    expect(text).toContain(`[output ${ids[0]} ${dispatchId}]\nA result`);
    expect(text).not.toContain(`[output ${ids[1]}`);
    expect(interrupted.details.runs).toMatchObject([
      { session: ids[0], status: "done", output: "A result" },
    ]);
    expect(interrupted.usage).toEqual(usage());
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: [ids[0]] })).usage).toEqual(
      usage(0),
    );
    expect(sessions[1].abort).not.toHaveBeenCalled();
    sessions[1].finish(
      assistant({ usage: usage(3), content: [{ type: "text", text: "B result" }] }),
    );
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: RESULT_MESSAGE_TYPE,
        content: expect.stringContaining("B result"),
        details: {
          runs: [
            expect.objectContaining({
              session: ids[1],
              status: "done",
              usage: expect.objectContaining(usage(5)),
            }),
          ],
        },
      }),
      { deliverAs: "followUp", triggerTurn: true },
    );
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage).toEqual(
      usage(5),
    );
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: ids })).usage).toEqual(
      usage(0),
    );
    expect(interrupted.details.runs).toHaveLength(1);
    expect(interrupted.usage).toEqual(usage());
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("lists scopes and stops all active sessions through the control tool", async () => {
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "work", name: "worker" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    expect(listed.content).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/worker: running.*openai\/unique.*medium.*2 tools/),
      },
    ]);
    const stopped = await h.execute(CONTROL_TOOL, { action: "stop" });
    expect(stopped.details.runs).toMatchObject([{ status: "aborted" }]);
    expect(sessions[0].abort).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("lists only the requested session ids", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "first" }, { task: "second" }, { task: "third" }],
    });
    const waiting = waitForRuns(launched);
    await vi.waitFor(() =>
      expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(3),
    );
    for (const session of sessions) session.finish(assistant());
    await waiting;
    const ids = launched.details.runs.map((run) => run.session);
    for (const requested of [[ids[1]], [ids[2], ids[0]]]) {
      const listed = await h.execute(CONTROL_TOOL, { action: "list", sessions: requested });
      const text = listed.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      expect(text.split("\n")).toHaveLength(requested.length);
      for (const id of ids) expect(text.includes(id)).toBe(requested.includes(id));
    }
  });

  it.each([{ ids: undefined }, { ids: [] }])(
    "returns an empty list for sessions=$ids",
    async ({ ids }) => {
      if (ids !== undefined) {
        h.branch.push(entry("saved", SESSION_ENTRY_TYPE, spec()));
        await h.emit({ type: "session_start", reason: "startup" });
      }
      const result = await h.execute(CONTROL_TOOL, { action: "list", sessions: ids });
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "No subagent sessions." }]);
      expect(result.details.runs).toEqual([]);
      expect(result.structuredContent).toEqual({ sessions: [] });
      expect(result.usage).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
    },
  );

  it("reports UNKNOWN_SESSION when every explicitly listed session id is unknown", async () => {
    h.branch.push(entry("saved", SESSION_ENTRY_TYPE, spec()));
    await h.emit({ type: "session_start", reason: "startup" });
    const result = await h.execute(CONTROL_TOOL, { action: "list", sessions: ["missing"] });
    expect(result).toEqual({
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
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { ids: ["missing"], unknown: ["missing"] },
    { ids: ["missing-a", "missing-b", "missing-a"], unknown: ["missing-a", "missing-b"] },
  ])(
    "reports no-run and unknown sessions in place for wait with $ids",
    async ({ ids, unknown }) => {
      const saved = spec({ id: "never-ran" });
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, saved));
      await h.emit({ type: "session_start", reason: "startup" });
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: "finish", name: "worker" }],
      });
      const [{ session: id, dispatchId }] = launched.details.runs;
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish(assistant());
      await expectFinished([id]);

      const result = await h.execute(CONTROL_TOOL, {
        action: "wait",
        sessions: [id, saved.id, ...ids],
      });
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([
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
      expect(result.details.runs).toMatchObject([{ session: id, status: "done" }]);
      expect(result.details.runs).toHaveLength(1);
      expect(result.structuredContent).toEqual({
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
      expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);
    },
  );

  it("stops a running session and includes the unknown-session entry once", async () => {
    const launched = await h.execute(SUBAGENT_TOOL, {
      runs: [{ task: "work", name: "worker" }],
    });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const [{ session: id, dispatchId }] = launched.details.runs;

    const result = await h.execute(CONTROL_TOOL, {
      action: "stop",
      sessions: [id, "missing", "missing"],
    });
    const text = result.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    expect(text).toBe(
      `stop\n- worker (session ${id}, dispatchId ${dispatchId}) aborted (no output)\n- session missing: no such session`,
    );
    expect(result.details.runs).toMatchObject([{ session: id, status: "aborted" }]);
    expect(result.details.runs).toHaveLength(1);
    expect(result.structuredContent).toEqual({
      runs: [
        { dispatchId, session: id, name: "worker", status: "aborted" },
        {
          session: "missing",
          error: "UNKNOWN_SESSION",
          message: 'Unknown subagent session "missing".',
        },
      ],
    });
    expect(sessions[0].abort).toHaveBeenCalledTimes(1);
  });

  it.each([
    { winner: "abort", toolCount: 0, settleCount: 1 },
    { winner: "finish", toolCount: 1, settleCount: 0 },
  ])(
    "delivers a stopped queued run exactly once when $winner wins",
    async ({ winner, toolCount, settleCount }) => {
      await h.emit({ type: "session_start", reason: "startup" });
      await h.emit({ type: "agent_start" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: 5 }, (_, index) => ({ task: `worker ${index + 1}` })),
      });
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(4),
      );
      const id = launched.details.runs[4].session;
      const peek = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
      expect(peek.details.runs).toMatchObject([{ session: id, status: "queued" }]);

      const controller = new AbortController();
      if (winner === "finish") {
        // The registry refreshes the status synchronously after handing off the finished run.
        h.setStatus.mockImplementationOnce(() => controller.abort());
      }
      const stopping = h.execute(
        CONTROL_TOOL,
        { action: "stop", sessions: [id] },
        controller.signal,
      );
      if (winner === "abort") controller.abort();
      const stopped = await stopping;
      expect(controller.signal.aborted).toBe(true);

      await vi.waitFor(async () => {
        const listed = await h.execute(CONTROL_TOOL, { action: "list", sessions: [id] });
        expect(listed.content).toMatchObject([
          { type: "text", text: expect.stringContaining("idle (last: aborted") },
        ]);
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
      const followUpRuns = h.sendMessage.mock.calls.flatMap(([message]) => matchingRuns(message));
      const delivered = [...toolRuns, ...settleRuns, ...followUpRuns];
      expect(
        delivered.length,
        `tool=${toolRuns.length}, settle=${settleRuns.length}, follow-ups=${followUpRuns.length}`,
      ).toBe(1);
      expect(toolRuns).toHaveLength(toolCount);
      expect(settleRuns).toHaveLength(settleCount);
      expect(followUpRuns).toHaveLength(0);
      expect(delivered).toMatchObject([{ status: "aborted" }]);
    },
  );

  it.each([false, true])(
    "appends the unknown-session note after a wait timeout, finished report=%s",
    async (includeFinished) => {
      vi.useFakeTimers();
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "first", name: "finished" },
          { task: "second", name: "running" },
        ],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(2);
      const ids = launched.details.runs.map((run) => run.session);
      const dispatchId = launched.details.runs[0].dispatchId;
      sessions[0].finish(assistant());
      await vi.advanceTimersByTimeAsync(0);
      await expectFinished([ids[0]]);
      const waiting = h.execute(CONTROL_TOOL, {
        action: "wait",
        sessions: [...(includeFinished ? ids : [ids[1]]), "missing"],
        timeout: 5,
      });
      await vi.advanceTimersByTimeAsync(5000);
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
      expect(text).toBe(expectedLines.join("\n"));
      expect(result.details.runs).toMatchObject(
        includeFinished ? [{ session: ids[0], status: "done" }] : [],
      );
      expect(result.details.runs).toHaveLength(includeFinished ? 1 : 0);
      expect(
        (await h.execute(CONTROL_TOOL, { action: "peek", sessions: [ids[1]] })).details.runs,
      ).toMatchObject([{ session: ids[1], status: "running" }]);
      expect(sessions[1].abort).not.toHaveBeenCalled();
    },
  );

  it.each([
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
  ])(
    "handles empty or unmatched targets for $action with sessions=$sessions",
    async ({ action, sessions: ids, isError, text, structured }) => {
      h.branch.push(entry("saved", SESSION_ENTRY_TYPE, spec({ id: "never-ran" })));
      await h.emit({ type: "session_start", reason: "startup" });
      const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "already finished" }] });
      const waiting = waitForRuns(launched);
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish(assistant());
      await waiting;
      const result = await h.execute(CONTROL_TOOL, { action, sessions: ids });
      expect(result.isError).toBe(isError);
      expect(result.content).toEqual([{ type: "text", text }]);
      expect(result.details.runs).toEqual([]);
      expect(result.structuredContent).toEqual(structured);
      expect(result.usage).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
    },
  );

  describe("peek control tool", () => {
    const startedAtMs = 1_700_000_000_000;

    beforeEach(() => {
      vi.spyOn(Date, "now").mockReturnValue(startedAtMs);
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
      expect(text).toContain("saved worker (session restored): idle");
      expect(text).toContain("session missing: no such session");
      expect(text).not.toContain("session restored: no such session");
      expect(result.details.runs).toEqual([]);
      expect(result.usage).toBeUndefined();
      expect(sdk.createAgentSession).not.toHaveBeenCalled();
    });

    it("defaults to active sessions and reports requested finished and unknown sessions in order", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { task: "inspect", name: "alpha" },
          { task: "review", name: "beta" },
          { task: "finish", name: "finished" },
        ],
      });
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(3),
      );
      const ids = launched.details.runs.map((run) => run.session);
      const dispatchId = launched.details.runs[0].dispatchId;
      sessions[2].finish(assistant());
      await expectFinished([ids[2]]);

      const result = await h.execute(CONTROL_TOOL, { action: "peek" });
      expect(result.content).toEqual([
        {
          type: "text",
          text: `### alpha (session ${ids[0]}, dispatchId ${dispatchId}): running, for 0s\n\nTask: inspect\n\n---\n\n### beta (session ${ids[1]}, dispatchId ${dispatchId}): running, for 0s\n\nTask: review`,
        },
      ]);
      expect(result.details.runs).toMatchObject([
        { session: ids[0], status: "running" },
        { session: ids[1], status: "running" },
      ]);
      expect(result.usage).toBeUndefined();

      const selected = await h.execute(CONTROL_TOOL, {
        action: "peek",
        sessions: [ids[1], ids[2], "missing"],
      });
      expect(selected.content).toEqual([
        {
          type: "text",
          text: [
            `### beta (session ${ids[1]}, dispatchId ${dispatchId}): running, for 0s\n\nTask: review`,
            `### finished (session ${ids[2]}, dispatchId ${dispatchId}): done\n\nFinished. Its result arrives as a follow-up message, or subagent_control wait returns it.`,
            "### session missing: no such session",
          ].join("\n\n---\n\n"),
        },
      ]);
      expect(selected.details.runs).toMatchObject([{ session: ids[1], status: "running" }]);
      expect(selected.usage).toBeUndefined();
    });

    it.each([{ sessions: undefined }, { sessions: [] }])(
      "returns no runs for empty targets $sessions",
      async ({ sessions: ids }) => {
        if (ids !== undefined) {
          await h.execute(SUBAGENT_TOOL, { runs: [{ task: "still active" }] });
          await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        }
        expect(await h.execute(CONTROL_TOOL, { action: "peek", sessions: ids })).toEqual({
          content: [{ type: "text", text: "No running subagents." }],
          details: { runs: [] },
          structuredContent: { runs: [] },
        });
      },
    );

    it("reports a queued run without a duration or activity and does not open it", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: Array.from({ length: 5 }, (_, index) => ({
          task: `task-${index}`,
          name: `worker-${index}`,
        })),
      });
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(4),
      );
      const { session: id, dispatchId } = launched.details.runs[4];
      const result = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
      expect(result.content).toEqual([
        {
          type: "text",
          text: `### worker-4 (session ${id}, dispatchId ${dispatchId}): queued\n\nTask: task-4\n\nWaiting for a free slot; at most 4 runs work at once.`,
        },
      ]);
      expect(result.details.runs).toMatchObject([{ session: id, status: "queued", items: [] }]);
      expect(result.details.runs[0].startedAt).toBeUndefined();
      expect(sdk.createAgentSession).toHaveBeenCalledTimes(4);
    });

    it("normalizes and truncates task, speech and tool arguments to 300-character previews", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ task: `  ${"t".repeat(301)}\n tail`, name: "worker" }],
      });
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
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
      expect(result.content).toEqual([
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

    it.each([false, true])(
      "preserves follow-up delivery and later wait usage, parent busy=%s",
      async (busy) => {
        if (busy) await h.emit({ type: "agent_start" });
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "work", name: "worker" }],
        });
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        const id = launched.details.runs[0].session;
        sessions[0].emit({
          type: "message_end",
          message: assistant({ usage: usage(2), content: [{ type: "text", text: "Working" }] }),
        });
        const peek = await h.execute(CONTROL_TOOL, { action: "peek" });
        expect(peek.usage).toBeUndefined();
        expect(sessions[0].abort).not.toHaveBeenCalled();
        expect(h.sendMessage).not.toHaveBeenCalled();

        sessions[0].finish(assistant({ usage: usage(3) }));
        await expectFinished([id]);
        const finishedPeek = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
        expect(finishedPeek.details.runs).toEqual([]);
        expect(finishedPeek.usage).toBeUndefined();
        if (busy) {
          expect(h.sendMessage).not.toHaveBeenCalled();
          await h.emit({ type: "agent_settled", aborted: false });
        }
        expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            details: { runs: [expect.objectContaining({ session: id, status: "done" })] },
          }),
          { deliverAs: "followUp", triggerTurn: true },
        );
        expect(peek.details.runs).toMatchObject([
          { session: id, status: "running", output: "Working", usage: usage(2) },
        ]);
        const waited = await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] });
        expect(waited.details.runs).toMatchObject([
          { session: id, status: "done", output: "Task complete" },
        ]);
        expect(waited.usage).toEqual(usage(5));
        expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] })).usage).toEqual(
          usage(0),
        );
        expect(h.sendMessage).toHaveBeenCalledTimes(1);
      },
    );

    describe("running reports", () => {
      let id: string;
      let dispatchId: string | undefined;

      beforeEach(async () => {
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "Inspect progress", name: "worker" }],
        });
        id = launched.details.runs[0].session;
        dispatchId = launched.details.runs[0].dispatchId;
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      });

      it.each([
        [1499, "1s"],
        [1500, "2s"],
        [59499, "59s"],
        [59500, "1m0s"],
        [61000, "1m1s"],
        [3599499, "59m59s"],
        [3599500, "1h0m"],
        [3661000, "1h1m"],
      ] as const)(
        "formats %i elapsed milliseconds as %s and omits zero usage",
        async (elapsedMs, duration) => {
          vi.mocked(Date.now).mockReturnValue(startedAtMs + elapsedMs);
          sessions[0].emit({ type: "agent_start" });
          const result = await h.execute(CONTROL_TOOL, { action: "peek" });
          expect(result.content).toEqual([
            {
              type: "text",
              text: `### worker (session ${id}, dispatchId ${dispatchId}): running, for ${duration}\n\nTask: Inspect progress`,
            },
          ]);
        },
      );

      it.each([
        [14_999, ""],
        [15_000, ", quiet for 15s"],
      ] as const)(
        "applies the quiet threshold from the start without session events after %i ms",
        async (elapsedMs, quiet) => {
          vi.mocked(Date.now).mockReturnValue(startedAtMs + elapsedMs);
          const result = await h.execute(CONTROL_TOOL, { action: "peek" });
          expect(result.content).toEqual([
            {
              type: "text",
              text: `### worker (session ${id}, dispatchId ${dispatchId}): running, for 15s${quiet}\n\nTask: Inspect progress`,
            },
          ]);
          expect(result.details.runs).toMatchObject([
            { session: id, status: "running", startedAt: startedAtMs, items: [] },
          ]);
        },
      );

      it.each([
        { turns: 1, label: "1 turn" },
        { turns: 2, label: "2 turns" },
      ])("reports $label and formatted context", async ({ turns, label }) => {
        vi.mocked(Date.now).mockReturnValue(startedAtMs + 65000);
        for (let turn = 0; turn < turns; turn++) {
          sessions[0].endTurn(assistant({ usage: { ...usage(), totalTokens: 1500 } }));
        }
        const result = await h.execute(CONTROL_TOOL, { action: "peek" });
        expect(result.content).toEqual([
          {
            type: "text",
            text: expect.stringContaining(`running, for 1m5s, ${label}, context 1.5k tokens\n`),
          },
        ]);
      });

      it("reports context tokens when the provider omits the total", async () => {
        sessions[0].endTurn(
          assistant({
            api: "openai-responses",
            usage: { ...usage(0), input: 30, output: 5 },
          }),
        );
        const result = await h.execute(CONTROL_TOOL, { action: "peek", sessions: [id] });
        expect(result.details.runs).toMatchObject([{ session: id, status: "running" }]);
        expect(result.content).toEqual([
          { type: "text", text: expect.stringContaining("context 35 tokens") },
        ]);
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
        vi.mocked(Date.now).mockReturnValue(startedAtMs + 1000);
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
        vi.mocked(Date.now).mockReturnValue(startedAtMs + 3500);
        sessions[0].emit({
          type: "tool_execution_end",
          toolCallId: "done",
          toolName: "bash",
          isError: false,
          result: { content: [], details: {} },
        });
        vi.mocked(Date.now).mockReturnValue(startedAtMs + 5000);
        sessions[0].emit({
          type: "tool_execution_end",
          toolCallId: "failed",
          toolName: "bash",
          isError: true,
          result: { content: [{ type: "text", text: "Error detail" }], details: {} },
        });
        vi.mocked(Date.now).mockReturnValue(startedAtMs + 6000);
        const result = await h.execute(CONTROL_TOOL, { action: "peek" });
        expect(result.content).toEqual([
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

      it.each([
        { prefix: "", marker: "", isError: false },
        { prefix: "discarded\n", marker: "...", isError: false },
        { prefix: "discarded\n", marker: "...", isError: true },
      ])(
        "shows full running output and a 300-code-point finished tail, prefix=$prefix, isError=$isError",
        async ({ prefix, marker, isError }) => {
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
          expect(running.content).toEqual([
            {
              type: "text",
              text: expect.stringContaining(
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
          expect(finished.content).toEqual([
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
        },
      );

      it.each([
        { limit: undefined, count: 10 },
        { limit: 3, count: 3 },
        { limit: 50, count: 12 },
      ])(
        "reports the last $count activities oldest first for limit=$limit without trimming details",
        async ({ limit, count }) => {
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
          expect(text).toContain(`Recent activity (last ${count} of 12, oldest first):`);
          expect(text.split("\n").filter((line) => line.startsWith("- said:"))).toEqual(
            Array.from({ length: count }, (_, index) => `- said: entry-${12 - count + index}`),
          );
          expect(result.details.runs[0].items).toHaveLength(12);
        },
      );
    });
  });

  it.each([
    { message: undefined, preview: undefined },
    { message: "  Focus\nonly\ton API\r\n ", preview: "Focus only on API" },
    { message: "x".repeat(120), preview: "x".repeat(120) },
    { message: "x".repeat(121), preview: `${"x".repeat(120)}...` },
  ])("renders the steering message preview: $preview", ({ message, preview }) => {
    const render = h.tools.get(CONTROL_TOOL)?.renderCall;
    if (!render) throw new Error("Missing control call renderer");
    const fg = vi.spyOn(h.ctx.ui.theme, "fg");
    const card = render(
      { action: "steer", sessions: ["session-1"], message },
      h.ctx.ui.theme,
      stub<Parameters<typeof render>[2]>({}),
    );
    const lines = card.render(200).map((line) => stripVTControlCharacters(line).trimEnd());
    expect(lines).toEqual([
      "subagent steer session-1",
      ...(preview === undefined ? [] : [`  ${preview}`]),
    ]);
    if (preview !== undefined) expect(fg).toHaveBeenCalledWith("dim", preview);
  });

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
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(3),
      );
      sessions[2].finish(assistant());
      await expectFinished([runs[2].session]);
    });

    it("steers all active sessions by default and reports their names and delivery timing", async () => {
      const message = "Focus on API changes\nKeep existing work";
      const result = await h.execute(CONTROL_TOOL, { action: "steer", message });
      for (const session of sessions.slice(0, 2)) {
        expect(session.steer).toHaveBeenCalledExactlyOnceWith(message, undefined, {
          source: "extension",
        });
      }
      expect(sessions[2].steer).not.toHaveBeenCalled();
      expect(result).toEqual({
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
      expect(sessions[1].steer).toHaveBeenCalledExactlyOnceWith("Check the API", undefined, {
        source: "extension",
      });
      for (const index of [0, 2]) expect(sessions[index].steer).not.toHaveBeenCalled();
    });

    it("starts every delivery before awaiting a slow input hook", async () => {
      let release!: () => void;
      const input = new Promise<void>((resolve) => {
        release = resolve;
      });
      sessions[0].steer.mockImplementationOnce(async () => {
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
      expect(sessions[1].steer).toHaveBeenCalledExactlyOnceWith("Check both", undefined, {
        source: "extension",
      });
      expect(JSON.stringify(result.content)).toContain(`beta (session ${runs[1].session})`);
    });

    it("rejects all steering targets when any session is unknown", async () => {
      const result = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[0].session, runs[2].session, "missing-id"],
        message: "Check the API",
      });
      expect(result).toEqual({
        isError: true,
        content: [{ type: "text", text: 'Unknown subagent session "missing-id".' }],
        details: { runs: [] },
        structuredContent: {
          error: "UNKNOWN_SESSION",
          session: "missing-id",
          message: 'Unknown subagent session "missing-id".',
        },
      });
      for (const session of sessions) expect(session.steer).not.toHaveBeenCalled();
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

      expect(sessions[0].steer).toHaveBeenCalledExactlyOnceWith(message, undefined, {
        source: "extension",
      });
      expect(sessions[1].steer).not.toHaveBeenCalled();
      expect(sessions[2].steer).not.toHaveBeenCalled();
      const [steered, missed] = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .split("\n\n");
      expect(steered).toContain(`Steered alpha (session ${running})`);
      expect(steered).not.toContain(finished);
      expect(missed).toContain(`finished (session ${finished})`);
      expect(missed).not.toContain(running);
      expect(result.structuredContent).toEqual({
        steered: [running],
        skipped: [finished],
      });
    });

    it("isolates an input hook failure in failures without losing steered or skipped siblings", async () => {
      sessions[1].steer.mockRejectedValueOnce(new Error("Hook rejected input"));
      const partial = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[0].session, runs[1].session, runs[2].session, runs[0].session],
        message: "Check everything",
      });
      expect(partial.isError).toBeUndefined();
      expect(partial.structuredContent).toEqual({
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
      expect(partialText).toContain(`Steered alpha (session ${runs[0].session}).`);
      expect(partialText).toContain(
        `Did not get the message (already finished or stopping): finished (session ${runs[2].session})`,
      );
      expect(partialText).toContain(
        `Delivery could not be confirmed: beta (session ${runs[1].session}): Hook rejected input.`,
      );

      sessions[1].steer.mockRejectedValueOnce(new Error("Hook rejected again"));
      const allFailed = await h.execute(CONTROL_TOOL, {
        action: "steer",
        sessions: [runs[1].session, runs[2].session],
        message: "Retry failed target",
      });
      expect(allFailed.isError).toBe(true);
      expect(allFailed.structuredContent).toEqual({
        error: "STEER_FAILED",
        message: expect.stringContaining("Steering delivery failed and could not be confirmed"),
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

    it.each([undefined, "", " \t\r\n "])(
      "rejects an empty steering message %j",
      async (message) => {
        const result = await h.execute(CONTROL_TOOL, { action: "steer", message });
        expect(result).toEqual({
          isError: true,
          content: [{ type: "text", text: "steer needs a message." }],
          details: { runs: [] },
          structuredContent: {
            error: "INVALID_ARGUMENTS",
            message: "steer needs a message.",
          },
        });
        for (const session of sessions) expect(session.steer).not.toHaveBeenCalled();
      },
    );

    it.each([{ sessions: undefined }, { sessions: [] }])(
      "rejects steering without targets, sessions=$sessions",
      async ({ sessions: ids }) => {
        if (ids === undefined) await h.execute(CONTROL_TOOL, { action: "stop" });
        const result = await h.execute(CONTROL_TOOL, {
          action: "steer",
          sessions: ids,
          message: "Check the API",
        });
        expect(result).toEqual({
          isError: true,
          content: [{ type: "text", text: "No running subagents." }],
          details: { runs: [] },
          structuredContent: {
            error: "NO_RUNNING_SUBAGENTS",
            message: "No running subagents.",
          },
        });
        for (const session of sessions) expect(session.steer).not.toHaveBeenCalled();
      },
    );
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
    const input = vi.fn(async (message: string) => {
      if (message === "first") await firstInput;
    });
    const received: string[] = [];
    const create = sdk.createAgentSession.getMockImplementation();
    if (!create) throw new Error("Missing createAgentSession mock implementation");
    sdk.createAgentSession.mockImplementationOnce(async (options) => {
      await opening;
      const result = await create(options);
      result.session.steer.mockImplementation(async (message) => {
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
      await vi.waitFor(() => expect(input).toHaveBeenCalledWith("first"));
      const third = steer("third");
      resumeFirstInput();
      await third;
      await vi.waitFor(() => expect(received).toHaveLength(3));
      expect(received).toEqual(["first", "second", "third"]);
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
    expect(listed.content).toEqual([
      { type: "text", text: expect.stringContaining("latest scope") },
    ]);
    expect(JSON.stringify(listed.content)).not.toMatch(/old scope|ignored/);
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
    const resumed = await h.execute(SUBAGENT_TOOL, { runs: [{ session: old.id, task: "resume" }] });
    const waiting = waitForRuns(resumed);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sdk.SessionManager.open).toHaveBeenCalledWith(old.file);
    expect(sdk.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ tools: ["grep", "mcp__"], thinkingLevel: "low" }),
    );
    expect(h.appendEntry).toHaveBeenCalledExactlyOnceWith(
      SESSION_ENTRY_TYPE,
      expect.objectContaining({ ...latest, runtime: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    );
    sessions[0].finish(assistant());
    await waiting;
    h.branch.length = 0;
    await h.emit({ type: "session_start", reason: "fork" });
    expect(sessions[0].dispose).toHaveBeenCalledTimes(1);
    expect((await h.execute(CONTROL_TOOL, { action: "list" })).content).toEqual([
      { type: "text", text: "No subagent sessions." },
    ]);
  });

  it.each(["tui", "rpc", "print", "json"] as const)(
    "restores valid branch entries and reports the invalid entry in %s mode",
    async (mode) => {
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
        entry("invalid-entry", SESSION_ENTRY_TYPE, { ...latest, thinking: "bogus" }),
        entry("second-valid", SESSION_ENTRY_TYPE, second),
        entry("unrelated-entry", "unrelated", { thinking: "bogus" }),
      ];
      h.branch.push(
        ...branch.map((item, index) => ({ ...item, parentId: branch[index - 1]?.id ?? null })),
      );

      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        await h.emit({ type: "session_start", reason: "startup" });
        const warning =
          /^Skipped invalid subagent session records:\ninvalid-entry: data\/thinking [^\n]+$/;
        if (mode === "tui") {
          const visible = h
            .renderUI(120)
            .split("\n")
            .map((line) => line.trim())
            .join("\n");
          expect.soft(visible).toMatch(warning);
        } else if (mode === "rpc") {
          expect
            .soft(h.notify)
            .toHaveBeenCalledExactlyOnceWith(expect.stringMatching(warning), "warning");
        } else {
          const output = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
          expect.soft(output.trimEnd()).toMatch(warning);
        }
        if (mode !== "tui") expect(h.setWidget).not.toHaveBeenCalled();
        if (mode !== "rpc") expect(h.notify).not.toHaveBeenCalled();
        if (mode === "tui" || mode === "rpc") expect(stderr).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }

      const listed = await h.execute(CONTROL_TOOL, { action: "list" });
      const lines = listed.content.flatMap((part) =>
        part.type === "text" ? part.text.split("\n") : [],
      );
      expect
        .soft(lines)
        .toEqual(
          expect.arrayContaining([
            expect.stringMatching(/saved-id latest scope:.*openai\/unique.*\bhigh\b.*2 tools/),
            expect.stringContaining("second-id second scope: idle [1 tools]"),
          ]),
        );
      expect(lines).toHaveLength(2);

      const task = "continue the oldest saved shape";
      const continued = await h.execute(SUBAGENT_TOOL, { runs: [{ session: second.id, task }] });
      const waiting = waitForRuns(continued);
      await vi.waitFor(() =>
        expect(sessions[0]?.prompt).toHaveBeenCalledWith(task, expect.anything()),
      );
      expect(sdk.createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: second.cwd, tools: ["grep", "mcp__"] }),
      );
      sessions[0].finish(assistant());
      expect((await waiting).details.runs).toMatchObject([{ session: second.id, status: "done" }]);
    },
  );

  it.each([
    { type: "session_start", reason: "resume" },
    { type: "session_tree", oldLeafId: "missing-entry", newLeafId: "valid" },
  ] as const)(
    "keeps tree warnings visible after the chat redraw and clears them on a clean $type",
    async (cleanRestore) => {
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
      expect(listed.content).toEqual([{ type: "text", text: expect.stringContaining(saved.id) }]);
      const visible = h.renderUI(120);
      expect(visible).toContain("Skipped invalid subagent session records:");
      expect(visible).toMatch(/null-entry: data .*object/);
      expect(visible).toMatch(/missing-entry: data .*object/);

      h.branch.splice(1);
      await h.emit(cleanRestore);
      expect(h.renderUI(120)).toBe("");
      expect(h.notify).not.toHaveBeenCalled();
    },
  );

  it("aborts the old branch and restores the tree branch without activating its own tools", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const old = sessions[0];
    const saved = spec({ id: "new-branch", file: "/sessions/new-branch.jsonl" });
    h.branch.push(entry("new-leaf", SESSION_ENTRY_TYPE, saved));
    h.setActiveTools(["read"]);
    h.setActiveTools.mockClear();
    await h.emit({ type: "session_tree", oldLeafId: "old-leaf", newLeafId: "new-leaf" });
    expect(old.abort).toHaveBeenCalledTimes(1);
    expect(old.dispose).toHaveBeenCalledTimes(1);
    expect(h.setActiveTools).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    expect(listed.content).toEqual([{ type: "text", text: expect.stringContaining(saved.id) }]);
    expect(JSON.stringify(listed.content)).not.toContain(launched.details.runs[0].session);
    const resumed = await h.execute(SUBAGENT_TOOL, {
      runs: [{ session: saved.id, task: "resume branch" }],
    });
    const waiting = waitForRuns(resumed);
    await vi.waitFor(() => expect(sessions[1]?.prompt).toHaveBeenCalled());
    expect(sdk.SessionManager.open).toHaveBeenCalledWith(saved.file);
    sessions[1].finish(assistant());
    expect((await waiting).details.runs).toMatchObject([{ session: saved.id, status: "done" }]);
    expect(h.setActiveTools).not.toHaveBeenCalled();
  });

  it.each(["session_tree", "session_shutdown"] as const)(
    "keeps the state from a later %s when tree transitions overlap",
    async (eventType) => {
      await h.emit({ type: "session_start", reason: "startup" });
      await h.execute(SUBAGENT_TOOL, { runs: [{ task: "old branch" }] });
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const old = sessions[0];
      old.abort.mockImplementationOnce(async () => {});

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
        expect(old.abort).toHaveBeenCalledTimes(1);
        if (eventType === "session_tree") expect(h.renderUI(120)).toContain("second-invalid:");
      } finally {
        old.finish();
        await Promise.all([first, second]);
      }

      expect(old.dispose).toHaveBeenCalledTimes(1);
      if (eventType === "session_tree") expect(h.renderUI(120)).toContain("second-invalid:");
      const listed = await h.execute(CONTROL_TOOL, { action: "list" });
      const lines = listed.content.flatMap((part) =>
        part.type === "text" ? part.text.split("\n") : [],
      );
      expect(lines).toEqual(
        eventType === "session_tree"
          ? [
              expect.stringContaining("shared second scope: idle"),
              expect.stringContaining("second-only scout: idle"),
            ]
          : ["No subagent sessions."],
      );
    },
  );

  it("retries a failed session append before prompting and restores the continued session", async () => {
    vi.spyOn(h.ctx.sessionManager, "getSessionFile").mockReturnValue("/sessions/parent.jsonl");
    h.appendEntry
      .mockImplementationOnce(() => {
        throw new Error("Could not append the session entry");
      })
      .mockImplementation((customType, data) => {
        h.branch.push(entry(`saved-${h.branch.length + 1}`, customType, structuredClone(data)));
      });
    await h.emit({ type: "session_start", reason: "startup" });

    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "start session" }] });
    const [{ session: id, status }] = (await waitForRuns(first)).details.runs;
    expect(status).toBe("failed");
    expect(sessions.flatMap(({ prompt }) => prompt.mock.calls)).toHaveLength(0);
    const changed = stub<ExtensionToolContext>({ ...h.ctx, isProjectTrusted: () => false });
    const drifted = await h.execute(
      SUBAGENT_TOOL,
      { runs: [{ session: id, task: "runtime drift" }] },
      undefined,
      undefined,
      changed,
    );
    expect(drifted).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/settings that have changed/) }],
      structuredContent: {
        error: "SESSION_UNAVAILABLE",
        session: id,
        message: expect.stringMatching(/settings that have changed/),
      },
    });

    const retryTask = "retry session";
    const retried = await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: retryTask }] });
    const waitingForRetry = waitForRuns(retried);
    await vi.waitFor(() => expect(sessions.at(-1)?.prompt.mock.lastCall?.[0]).toBe(retryTask));
    sessions[sessions.length - 1].finish(assistant());
    expect((await waitingForRetry).details.runs).toMatchObject([{ session: id, status: "done" }]);
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);

    await h.emit({ type: "session_tree", oldLeafId: null, newLeafId: h.branch.at(-1)?.id ?? null });
    expect.soft(h.appendEntry).toHaveBeenCalledTimes(2);
    expect.soft(h.branch).toHaveLength(1);
    const listed = await h.execute(CONTROL_TOOL, { action: "list" });
    expect(listed.content).toEqual([{ type: "text", text: expect.stringContaining(id) }]);

    const restoreTask = "continue restored session";
    const restored = await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: restoreTask }] });
    const waitingForRestore = waitForRuns(restored);
    await vi.waitFor(() => expect(sessions.at(-1)?.prompt.mock.lastCall?.[0]).toBe(restoreTask));
    sessions[sessions.length - 1].finish(assistant());
    expect((await waitingForRestore).details.runs).toMatchObject([{ session: id, status: "done" }]);
    expect(h.appendEntry).toHaveBeenCalledTimes(2);
  });

  it("truncates UTF-8 output at whole code points within the payload byte cap", async () => {
    const output = `x${"😀".repeat(25600)}`;
    const launched = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "large output" }] });
    const waiting = waitForRuns(launched);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].finish(assistant({ content: [{ type: "text", text: output }] }));
    const [{ session, dispatchId }] = launched.details.runs;
    const result = await waiting;
    const text = result.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    const heading = `\n\n[output ${session} ${dispatchId}]\n`;
    const bodyStart = text.indexOf(heading);
    const noticeStart = text.indexOf("\n\n[Output truncated:");
    expect(bodyStart).toBeGreaterThan(0);
    expect(noticeStart).toBeGreaterThan(bodyStart);
    const payload = text.slice(bodyStart + heading.length, noticeStart);
    expect(payload.isWellFormed()).toBe(true);
    expect(payload).toBe(`x${"😀".repeat(Math.floor((50 * 1024 - 1) / 4))}`);
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(result.structuredContent).toEqual({
      runs: [
        {
          dispatchId,
          session,
          name: "large output",
          status: "done",
          output: payload,
          truncated: true,
        },
      ],
    });
    expect(result.details.runs[0].output).toBe(output);
  });

  it.each(["shutdown", "tree"] as const)(
    "retires automatic delivery during %s and completes existing waits",
    async (action) => {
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
      await vi.waitFor(() =>
        expect(sessions.filter((session) => session.prompt.mock.calls.length)).toHaveLength(3),
      );
      sessions[0].finish();
      await expectFinished([id]);
      expect(h.sendMessage).not.toHaveBeenCalled();
      const waitingChild = sessions[2];
      waitingChild.abort.mockImplementationOnce(async () => {});
      h.branch.push(entry("replacement", SESSION_ENTRY_TYPE, spec({ id })));
      const settled = vi.fn();
      const pending = h
        .emit(
          action === "shutdown"
            ? { type: "session_shutdown", reason: "quit" }
            : { type: "session_tree", oldLeafId: null, newLeafId: "replacement" },
        )
        .then(settled);
      try {
        await vi.waitFor(() => expect(waitingChild.abort).toHaveBeenCalledTimes(1));
        expect(settled).not.toHaveBeenCalled();
        for (const session of sessions) expect(session.dispose).not.toHaveBeenCalled();
        expect((await h.execute(CONTROL_TOOL, { action: "list" })).content).toEqual([
          { type: "text", text: "No subagent sessions." },
        ]);
      } finally {
        waitingChild.finish();
      }
      await pending;
      expect((await waiting).details.runs).toMatchObject([
        { task: "claimed on the old branch", status: "aborted" },
      ]);
      for (const session of sessions) {
        expect(session.extensionRunner.emit).toHaveBeenCalledWith({
          type: "session_shutdown",
          reason: "quit",
        });
        expect(session.dispose).toHaveBeenCalledTimes(1);
      }
      expect(await h.emit(beforeSettle())).toBeUndefined();
      await h.emit({ type: "agent_settled", aborted: false });
      expect(h.sendMessage).not.toHaveBeenCalled();
      if (action === "shutdown") {
        expect(h.setStatus).toHaveBeenLastCalledWith(UI_KEY, undefined);
        expect(h.setWidget).toHaveBeenLastCalledWith(UI_KEY, undefined);
        const branch = h.branch;
        h = harness();
        h.branch.push(...branch);
        await h.emit({ type: "session_start", reason: "startup" });
      }
      await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: "new branch" }] });
      await vi.waitFor(() => expect(sessions[3]?.prompt).toHaveBeenCalled());
      sessions[3].finish();
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
      expect(h.sendMessage.mock.calls[0][0].details).toMatchObject({
        runs: [{ session: id, task: "new branch" }],
      });
    },
  );

  it("rejects new background runs while parent shutdown is closing a child", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    const originalTask = "run before shutdown";
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: originalTask }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt.mock.lastCall?.[0]).toBe(originalTask));
    const child = sessions[0];

    let releaseCleanup = () => {};
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    child.extensionRunner.emit.mockImplementationOnce(() => cleanupGate);
    const shutdown = { type: "session_shutdown", reason: "quit" } as const;
    const closing = h.emit(shutdown);
    try {
      await vi.waitFor(() => expect(child.extensionRunner.emit).toHaveBeenCalledWith(shutdown));
      expect(child.dispose).not.toHaveBeenCalled();
      expect
        .soft(await h.execute(SUBAGENT_TOOL, { runs: [{ task: "run during shutdown" }] }))
        .toEqual({
          isError: true,
          content: [{ type: "text", text: "Subagent sessions were shut down." }],
          details: { runs: [] },
          structuredContent: {
            error: "SESSIONS_SHUT_DOWN",
            message: "Subagent sessions were shut down.",
          },
        });
    } finally {
      releaseCleanup();
      await closing;
    }

    expect(sessions.flatMap(({ prompt }) => prompt.mock.calls.map(([task]) => task))).toEqual([
      originalTask,
    ]);
  });

  it("awaits a pending session creation on shutdown and closes the late session without a follow-up", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const create = sdk.createAgentSession.getMockImplementation();
    if (!create) throw new Error("Missing createAgentSession mock implementation");
    sdk.createAgentSession.mockImplementationOnce(async (options) => {
      await gate;
      return create(options);
    });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "opening" }] });
    await vi.waitFor(() => expect(sdk.createAgentSession).toHaveBeenCalledTimes(1));
    const settled = vi.fn();
    const closing = h.emit({ type: "session_shutdown", reason: "quit" }).then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    release();
    await closing;
    expect(sessions).toHaveLength(1);
    expect(sessions[0].prompt).not.toHaveBeenCalled();
    expect(sessions[0].extensionRunner.emit).toHaveBeenCalledWith({
      type: "session_shutdown",
      reason: "quit",
    });
    expect(sessions[0].dispose).toHaveBeenCalledTimes(1);
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("clears UI status even when shutting down a child session fails", async () => {
    await h.emit({ type: "session_start", reason: "startup" });
    await h.execute(SUBAGENT_TOOL, { runs: [{ task: "background" }] });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].extensionRunner.emit.mockImplementationOnce(async () => {
      for (const [onError] of sessions[0].extensionRunner.onError.mock.calls) {
        onError({
          extensionPath: "broken-extension.ts",
          event: "session_shutdown",
          error: "Shutdown hook failed",
        });
      }
    });
    h.setStatus.mockClear();
    const closing = h.emit({ type: "session_shutdown", reason: "quit" });
    await expect(closing).rejects.toThrow("Failed to close subagent sessions.");
    await expect(closing).rejects.toBeInstanceOf(AggregateError);
    await expect(closing).rejects.toMatchObject({
      errors: [
        { message: "Subagent session shutdown failed: broken-extension.ts: Shutdown hook failed" },
      ],
    });
    expect(sessions[0].dispose).toHaveBeenCalledTimes(1);
    expect(h.setStatus).toHaveBeenCalledExactlyOnceWith(UI_KEY, undefined);
    expect(h.sendMessage).not.toHaveBeenCalled();
    h.setStatus.mockClear();
    await h.emit({ type: "session_shutdown", reason: "quit" });
    expect(h.setStatus).not.toHaveBeenCalled();
  });

  it("reports new usage when a previously reported session runs again", async () => {
    const first = await h.execute(SUBAGENT_TOOL, { runs: [{ task: "first" }] });
    const waitingForFirst = waitForRuns(first);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    sessions[0].finish(assistant());
    const firstResult = await waitingForFirst;
    const id = firstResult.details.runs[0].session;
    expect(firstResult.usage).toEqual(usage());
    const second = await h.execute(SUBAGENT_TOOL, { runs: [{ session: id, task: "second" }] });
    const waitingForSecond = waitForRuns(second);
    await vi.waitFor(() => expect(sessions[0].prompt).toHaveBeenCalledTimes(2));
    sessions[0].finish(assistant({ usage: usage(2) }));
    expect((await waitingForSecond).usage).toEqual(usage(2));
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);
    expect((await h.execute(CONTROL_TOOL, { action: "wait", sessions: [id] })).usage).toEqual(
      usage(0),
    );
  });

  describe.each([1, 2, 4])("usage with %i concurrent runs", (count) => {
    const tasks = () => Array.from({ length: count }, (_, i) => ({ task: `task-${i}` }));
    const expected = () => usage((count * (count + 1)) / 2);
    async function complete() {
      await vi.waitFor(() =>
        expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(count),
      );
      for (let i = count - 1; i >= 0; i--) sessions[i].finish(assistant({ usage: usage(i + 1) }));
    }
    async function expectNoRepeat(ids: string[]) {
      for (const action of ["wait", "wait", "stop"]) {
        const result = await h.execute(CONTROL_TOOL, { action, sessions: ids });
        expect(result.usage).toEqual(usage(0));
      }
    }

    it("reports claimed background usage once across concurrent waits", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, { runs: tasks() });
      const ids = launched.details.runs.map((r) => r.session);
      const waiting = h.execute(CONTROL_TOOL, { action: "wait" });
      const again = h.execute(CONTROL_TOOL, { action: "wait", sessions: ids });
      await complete();
      expect((await waiting).usage).toEqual(expected());
      expect((await again).usage).toEqual(usage(0));
      await expectNoRepeat(ids);
      expect(h.sendMessage).not.toHaveBeenCalled();
    });

    it("reports completed background usage once in a later wait after follow-up delivery", async () => {
      const launched = await h.execute(SUBAGENT_TOOL, { runs: tasks() });
      await complete();
      const ids = launched.details.runs.map((run) => run.session);
      await expectFinished(ids);
      expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          details: {
            runs: [
              expect.objectContaining({
                session: ids[count - 1],
                usage: expect.objectContaining(usage(count)),
              }),
            ],
          },
        }),
        { deliverAs: "followUp", triggerTurn: true },
      );
      const boundary = await h.emit(beforeSettle());
      if (count === 1) {
        expect(boundary).toBeUndefined();
      } else {
        expect(boundary).toMatchObject({
          entries: [
            {
              details: {
                runs: ids
                  .slice(0, -1)
                  .reverse()
                  .map((id, index) =>
                    expect.objectContaining({
                      session: id,
                      usage: expect.objectContaining(usage(count - 1 - index)),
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
      expect(collected.details.runs).toHaveLength(count);
      expect(collected.usage).toEqual(expected());
      await expectNoRepeat(launched.details.runs.map((r) => r.session));
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
    });
  });
  it.each([
    ["list", true],
    ["agents", true],
    ["peek", true],
    ["wait", true],
    ["stop", true],
    ["steer", true],
    ["feedback", false],
    ["save_agent", false],
  ] as const)("validates control action %s through the tool schema", (action, accepted) => {
    const tool = h.tools.get(CONTROL_TOOL);
    if (!tool) throw new Error("Missing control tool");
    expect(Check(tool.parameters, { action })).toBe(accepted);
  });

  it.each([
    ["any", true],
    ["all", true],
    ["first", false],
  ] as const)("validates wait until %s through the tool schema", (until, accepted) => {
    const tool = h.tools.get(CONTROL_TOOL);
    if (!tool) throw new Error("Missing control tool");
    expect(Check(tool.parameters, { action: "wait", until })).toBe(accepted);
  });

  it.each([
    [undefined, true],
    [0, false],
    [1, true],
    [3600, true],
    [3601, false],
    [1.5, false],
    ["1", false],
  ] as const)("validates wait timeout %s through the control schema", (timeout, accepted) => {
    const control = h.tools.get(CONTROL_TOOL);
    if (!control) throw new Error("Missing control tool");
    expect(Check(control.parameters, { action: "wait", timeout })).toBe(accepted);
  });

  it.each([
    { label: "no extra fields", extras: {}, accepted: true },
    { label: "background true", extras: { background: true }, accepted: false },
    { label: "background false", extras: { background: false }, accepted: false },
    { label: "timeout", extras: { timeout: 5 }, accepted: false },
    { label: "unknown field", extras: { unexpected: true }, accepted: false },
  ])("validates dispatch arguments with $label", ({ extras, accepted }) => {
    const dispatch = h.tools.get(SUBAGENT_TOOL);
    if (!dispatch) throw new Error("Missing dispatch tool");
    expect(Check(dispatch.parameters, { runs: [{ task: "inspect" }], ...extras })).toBe(accepted);
  });

  describe("agent presets", () => {
    let root: string;
    let agentDir: string;
    let cwd: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "pi-index-agents-"));
      agentDir = join(root, "user");
      cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      sdk.getAgentDir.mockReturnValue(agentDir);
      h.ctx.cwd = cwd;
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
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

    it.each([false, true])(
      "uses trusted agent precedence when reporting reached tools, trusted=%s",
      async (trusted) => {
        defineAgent("scout", { tools: ["mcp__user__ping"] });
        defineAgent("scout", { tools: ["mcp__project__ping"] }, "project");
        h.ctx.isProjectTrusted = () => trusted;
        await h.emit({ type: "session_start", reason: "startup" });
        const reach = h.tools.get(SUBAGENT_TOOL)?.reachesTools;
        expect(reach?.({ runs: [{ agent: "scout", task: "inspect" }] })).toEqual([
          trusted ? "mcp__project__ping" : "mcp__user__ping",
        ]);
        expect(reach?.({ runs: [{ agent: "scout", task: "inspect", tools: ["read"] }] })).toEqual(
          [],
        );
      },
    );

    it("reports an agent wildcard and inherits no MCP tools when its tools are omitted", async () => {
      defineAgent("wild", { tools: ["mcp__*"] });
      defineAgent("default");
      await h.emit({ type: "session_start", reason: "startup" });
      const reach = h.tools.get(SUBAGENT_TOOL)?.reachesTools;
      expect(reach?.({ runs: [{ agent: "wild", task: "inspect" }] })).toBe("all");
      expect(reach?.({ runs: [{ agent: "default", task: "inspect" }] })).toEqual([]);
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

    it.each([
      { name: "  custom reviewer  ", expected: "custom reviewer" },
      { name: '  reviewer "quoted"  ', expected: 'reviewer "quoted"' },
      { name: " \t researcher \t ", expected: "researcher" },
    ])("dispatches the trimmed name from quoted frontmatter: $name", async ({ name, expected }) => {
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
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(h.appendEntry).toHaveBeenCalledWith(
        SESSION_ENTRY_TYPE,
        expect.objectContaining({ agent: expected, name: expected, role: "Custom role" }),
      );
      sessions[0].finish(assistant());
      expect((await waiting).details.runs).toMatchObject([
        { agent: expected, name: expected, role: "Custom role", status: "done" },
      ]);
    });

    it.each(THINKING_LEVELS)("accepts thinking %s in the dispatch schema", (thinking) => {
      const tool = h.tools.get(SUBAGENT_TOOL);
      if (!tool) throw new Error("Missing dispatch tool");
      expect(Check(tool.parameters, { runs: [{ task: "inspect", thinking }] })).toBe(true);
    });

    it("rejects unsupported thinking in the dispatch schema", () => {
      const tool = h.tools.get(SUBAGENT_TOOL);
      if (!tool) throw new Error("Missing dispatch tool");
      expect(Check(tool.parameters, { runs: [{ task: "inspect", thinking: "hgh" }] })).toBe(false);
    });

    describe("bundled agents", () => {
      it("lists the bundled scope for every packaged agent", async () => {
        const result = await h.execute(CONTROL_TOOL, { action: "agents" });
        const text = textOf(result);
        for (const name of ["researcher", "reviewer", "scout", "test-writer", "worker"]) {
          expect(text).toContain(`${name} (bundled):`);
        }
        expect(result.details).toEqual({ runs: [] });
      });

      it.each([
        {
          name: "researcher",
          tools: ["read", "grep", "find", "ls", "bash", "*search*", "*fetch*"],
        },
        { name: "reviewer", tools: ["read", "grep", "find", "ls", "bash"] },
        { name: "scout", tools: ["read", "grep", "find", "ls"] },
        { name: "test-writer", tools: ["read", "bash", "write", "edit"] },
        { name: "worker", tools: ["read", "bash", "write", "edit"] },
      ])("starts $name with its packaged role and tool scope", async ({ name, tools }) => {
        const { body } = parseFrontmatter(
          readFileSync(new URL(`../agents/${name}.md`, import.meta.url), "utf8"),
        );
        h.setActiveTools(["read", "bash", "write", "edit", SUBAGENT_TOOL, CONTROL_TOOL]);
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ agent: name, task: "Inspect the change" }],
        });
        const waiting = waitForRuns(launched);
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        expect(h.appendEntry).toHaveBeenCalledExactlyOnceWith(
          SESSION_ENTRY_TYPE,
          expect.objectContaining({
            agent: name,
            role: body.trim(),
            tools,
          }),
        );
        expect(sdk.createAgentSession).toHaveBeenCalledWith(
          expect.objectContaining({
            tools: [...tools, "mcp__"],
            excludeTools: [SUBAGENT_TOOL, CONTROL_TOOL],
          }),
        );
        expect(sessions[0].tools.has("agent_memory")).toBe(false);
        const options = sdk.DefaultResourceLoader.mock.calls[0]?.[0];
        expect(options?.appendSystemPromptOverride?.(["Base prompt"])).toContain(body.trim());
        sessions[0].finish(assistant());
        expect((await waiting).details.runs).toMatchObject([
          { agent: name, role: body.trim(), tools, status: "done" },
        ]);
      });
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

      it.each([undefined, {}, { models: {} }])(
        "omits the section for absent or empty config %j",
        async (config) => {
          if (config !== undefined) configureModels(config);
          expect(await promptSections()).toEqual({ existing: "Keep this section" });
        },
      );

      it("does not read config or add a section when the dispatch tool is inactive", async () => {
        configureModels({ models: { "openai/unique": {} } });
        h.setActiveTools(["read", CONTROL_TOOL]);
        const read = vi.spyOn(modelChoices, "readModelChoices");
        expect(await promptSections()).toEqual({ existing: "Keep this section" });
        expect(read).not.toHaveBeenCalled();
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
        expect(sections.existing).toBe("Keep this section");
        expect(sections[MODELS_SECTION]?.split("\n").slice(1)).toEqual([
          "- openai/unique (thinking low): Routine tasks",
          "- other/unique (thinking high, unavailable now): Deep analysis",
        ]);
      });

      it.each([false, true])(
        "uses project trust when building the prompt, trusted=%s",
        async (trusted) => {
          configureModels({ models: { "openai/unique": { description: "User choice" } } });
          configureModels({ models: { "openai/unique": { description: "Project choice" } } }, true);
          h.ctx.isProjectTrusted = () => trusted;
          expect((await promptSections())[MODELS_SECTION]?.split("\n").slice(1)).toEqual([
            `- openai/unique: ${trusted ? "Project" : "User"} choice`,
          ]);
        },
      );

      it.each([false, true])(
        "includes the file and invalid field in config errors, project=%s",
        async (project) => {
          const file = configureModels(
            { models: { "openai/unique": { description: "Useful", thinking: "hgh" } } },
            project,
          );
          const sections = await promptSections();
          expect(sections.existing).toBe("Keep this section");
          expect(sections[MODELS_SECTION]).toContain(file);
          expect(sections[MODELS_SECTION]).toContain('models["openai/unique"].thinking');
          expect(sections[MODELS_SECTION]).toContain(
            "Tell the user. Until it is fixed, a new run that gives a model, or starts an agent that gives one, fails unless the run or its agent also gives thinking; leave model out to use the current one.",
          );
        },
      );

      it.each([
        { label: "run model", preset: {}, request: { model: "unique" } },
        { label: "agent model", preset: { model: "unique" }, request: {} },
      ])(
        "rejects a $label without thinking when config is invalid",
        async ({ preset, request }) => {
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
        },
      );

      it.each([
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
      ])("dispatches with $label despite invalid config", async ({ preset, request, expected }) => {
        configureModels({
          models: { "openai/unique": { description: "Useful", thinking: "hgh" } },
        });
        defineAgent("configured", preset);
        const read = vi.spyOn(modelChoices, "readModelChoices");
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ agent: "configured", task: "inspect", ...request }],
        });
        const waiting = waitForRuns(launched);
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        expect(read).not.toHaveBeenCalled();
        expect(sdk.createAgentSession).toHaveBeenCalledWith(
          expect.objectContaining({ thinkingLevel: expected }),
        );
        sessions[0].finish(assistant());
        expect((await waiting).details.runs).toMatchObject([
          { model: "openai/unique", thinking: expected, status: "done" },
        ]);
      });

      it("reads config and model availability again on the next turn", async () => {
        configureModels({ models: { "openai/unique": { description: "First choice" } } });
        expect((await promptSections())[MODELS_SECTION]).toContain("First choice");
        configureModels({ models: { "openai/next": { description: "Next choice" } } });
        h.ctx.modelRegistry = modelRegistry([model("next")]);
        expect((await promptSections())[MODELS_SECTION]?.split("\n").slice(1)).toEqual([
          "- openai/next: Next choice",
        ]);
      });

      it.each([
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
      ])("resolves thinking for $label", async ({ preset, request, expected, readsList }) => {
        configureModels({
          models: { "openai/unique": { description: "Useful", thinking: "high" } },
        });
        defineAgent("researcher", preset);
        h.ctx.model = model();
        h.ctx.modelRegistry = modelRegistry([model(), model("parent")]);
        const read = vi.spyOn(modelChoices, "readModelChoices");
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "inspect", agent: "researcher", ...request }],
        });
        expect(launched.details.runs[0].thinking).toBe(expected);
        expect(read).toHaveBeenCalledTimes(readsList ? 1 : 0);
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        expect(h.appendEntry).toHaveBeenCalledWith(
          SESSION_ENTRY_TYPE,
          expect.objectContaining({ thinking: expected }),
        );
        expect(sdk.createAgentSession).toHaveBeenCalledWith(
          expect.objectContaining({ thinkingLevel: expected }),
        );
      });

      it("inherits the current level when the selected list entry has no thinking", async () => {
        configureModels({ models: { "openai/unique": { description: "Useful" } } });
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "inspect", model: "unique" }],
        });
        expect(launched.details.runs[0].thinking).toBe("medium");
      });

      it.each([
        { reasoning: true, thinking: "xhigh", expected: "high" },
        { reasoning: false, thinking: "high", expected: "off" },
      ])(
        "clamps listed thinking $thinking for reasoning=$reasoning",
        async ({ reasoning, thinking, expected }) => {
          configureModels({ models: { "openai/unique": { description: "Useful", thinking } } });
          h.ctx.modelRegistry = modelRegistry([{ ...model(), reasoning }]);
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ task: "inspect", model: "unique" }],
          });
          expect(launched.details.runs[0].thinking).toBe(expected);
          await vi.waitFor(() =>
            expect(sdk.createAgentSession).toHaveBeenCalledWith(
              expect.objectContaining({ thinkingLevel: expected }),
            ),
          );
        },
      );

      it.each([false, true])(
        "uses project trust for listed thinking, trusted=%s",
        async (trusted) => {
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
          expect(launched.details.runs[0].thinking).toBe(trusted ? "high" : "low");
        },
      );

      it.each([false, true])(
        "does not read invalid config when no model is chosen, agent=%s",
        async (useAgent) => {
          configureModels({ models: { "openai/unique": {} } });
          if (useAgent) defineAgent("researcher");
          const read = vi.spyOn(modelChoices, "readModelChoices");
          const launched = await h.execute(SUBAGENT_TOOL, {
            runs: [{ task: "inspect", agent: useAgent ? "researcher" : undefined }],
          });
          expect(launched.details.runs[0]).toMatchObject({
            model: "openai/unique",
            thinking: "medium",
          });
          expect(read).not.toHaveBeenCalled();
        },
      );
    });

    it.each([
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
    ])(
      "resolves model and thinking from the $source",
      async ({ preset, overrides, model: selected, thinking }) => {
        defineAgent("researcher", preset);
        h.ctx.model = model("parent");
        h.ctx.modelRegistry = modelRegistry([model("parent"), model("preset"), model("override")]);
        const create = vi.spyOn(SubagentRegistry.prototype, "create");
        const launched = await h.execute(SUBAGENT_TOOL, {
          runs: [{ task: "inspect", agent: "researcher", ...overrides }],
        });
        expect(create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            agent: "researcher",
            name: "researcher",
            role: "Agent role",
            cwd,
            model: `openai/${selected}`,
            thinking,
            tools: ["read", "bash"],
          }),
        );
        expect(launched.details.runs[0]).toMatchObject({ agent: "researcher", name: "researcher" });
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        expect(sessions[0].tools.has("agent_memory")).toBe(false);
      },
    );

    it("appends the run role and lets its name and cwd override the agent defaults", async () => {
      defineAgent("researcher", { role: "Find evidence" });
      mkdirSync(join(cwd, "nested"));
      const create = vi.spyOn(SubagentRegistry.prototype, "create");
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
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "focused",
          agent: "researcher",
          role: "Find evidence\n\nCheck tests",
          cwd: join(cwd, "nested"),
        }),
      );
    });

    it("does not append prompt content for an agent without a role", async () => {
      defineAgent("empty", { role: "" });
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [{ agent: "empty", task: "inspect" }],
      });
      const waiting = waitForRuns(launched);
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const options = sdk.DefaultResourceLoader.mock.calls[0]?.[0];
      expect(options?.appendSystemPromptOverride?.(["Base prompt"])).toEqual(["Base prompt"]);
      sessions[0].finish(assistant());
      expect((await waiting).details.runs[0].status).toBe("done");
    });

    it.each([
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
    ])("selects $label", async ({ preset, request, tools }) => {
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
      expect(h.tools.get(SUBAGENT_TOOL)?.reachesTools?.(params)).toEqual([]);
      const launched = await h.execute(SUBAGENT_TOOL, params);
      const waiting = waitForRuns(launched);
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(h.appendEntry).toHaveBeenCalledWith(
        SESSION_ENTRY_TYPE,
        expect.objectContaining({ tools, agent: "researcher", role: "Agent role" }),
      );
      expect(sdk.createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: [...tools, "mcp__"],
          excludeTools: [SUBAGENT_TOOL, CONTROL_TOOL],
        }),
      );
      sessions[0].finish(assistant());
      expect((await waiting).details.runs).toMatchObject([{ tools, status: "done" }]);
    });

    it("discovers once for a batch and rejects an unknown agent before starting any run", async () => {
      defineAgent("researcher");
      const discover = vi.spyOn(agentDefinitions, "discoverAgents");
      await expectRejectedBatch(
        [
          { task: "plain" },
          { agent: "researcher", task: "valid" },
          { agent: "missing", task: "invalid" },
        ],
        'Unknown agent "missing". subagent_control agents lists them.',
      );
      expect(discover).toHaveBeenCalledExactlyOnceWith(cwd, true, expect.any(Array));
      discover.mockClear();
      await h.execute(SUBAGENT_TOOL, {
        runs: [
          { agent: "researcher", task: "one" },
          { agent: "researcher", task: "two" },
        ],
      });
      expect(discover).toHaveBeenCalledExactlyOnceWith(cwd, true, expect.any(Array));
    });

    it.each([false, true])(
      "reports an unknown agent with only relevant diagnostics, skipped=%s",
      async (skipped) => {
        defineAgent("valid");
        const problems = skipped ? defineInvalidAgents() : [];
        const discover = vi.spyOn(agentDefinitions, "discoverAgents");
        const message = skipped
          ? `Unknown agent "missing". Agent files skipped as invalid, one of which may be it:\n${problems.join("\n")}\nsubagent_control agents lists them.`
          : 'Unknown agent "missing". subagent_control agents lists them.';
        const rejected = await h.execute(SUBAGENT_TOOL, {
          runs: [
            { agent: "valid", task: "valid" },
            { agent: "missing", task: "invalid" },
          ],
        });
        expect(rejected).toEqual({
          isError: true,
          content: [{ type: "text", text: message }],
          details: { runs: [] },
          structuredContent: {
            error: "UNKNOWN_AGENT",
            agent: "missing",
            message,
          },
        });
        expect(discover).toHaveBeenCalledExactlyOnceWith(cwd, true, problems);
        expect(sdk.createAgentSession).not.toHaveBeenCalled();
        expect(h.appendEntry).not.toHaveBeenCalled();
      },
    );

    it("starts valid agents despite invalid files and discovers only once for the batch", async () => {
      defineAgent("valid");
      const problems = defineInvalidAgents();
      const discover = vi.spyOn(agentDefinitions, "discoverAgents");
      const launched = await h.execute(SUBAGENT_TOOL, {
        runs: [
          { agent: "valid", task: "one" },
          { agent: "valid", task: "two" },
        ],
      });
      const waiting = waitForRuns(launched);
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(2);
        for (const session of sessions) expect(session.prompt).toHaveBeenCalled();
      });
      for (const session of sessions) session.finish(assistant());
      expect((await waiting).details.runs).toMatchObject([
        { agent: "valid", status: "done" },
        { agent: "valid", status: "done" },
      ]);
      expect(discover).toHaveBeenCalledExactlyOnceWith(cwd, true, problems);
    });

    it.each([false, true])(
      "appends invalid file diagnostics only when files were skipped, skipped=%s",
      async (skipped) => {
        defineAgent("valid");
        const listing = textOf(await h.execute(CONTROL_TOOL, { action: "agents" }));
        const problems = skipped ? defineInvalidAgents() : [];
        const discover = vi.spyOn(agentDefinitions, "discoverAgents");
        const result = await h.execute(CONTROL_TOOL, { action: "agents" });
        expect(textOf(result)).toBe(
          skipped
            ? `${listing}\n\nSkipped as invalid, tell the user:\n${problems.join("\n")}`
            : listing,
        );
        expect(textOf(result)).toContain("- valid (user): valid work [default tools]");
        expect(result.details).toEqual({ runs: [] });
        expect(discover).toHaveBeenCalledExactlyOnceWith(cwd, true, problems);
      },
    );

    it.each([false, true])(
      "lists agents with model and tool metadata, trusted=%s",
      async (trusted) => {
        defineAgent("shared");
        defineAgent("empty");
        defineAgent("shared", { description: "Project definition" }, "project");
        defineAgent("worker", { model: "openai/unique", thinking: "high", tools: ["read"] });
        h.ctx.isProjectTrusted = () => trusted;
        const result = await h.execute(CONTROL_TOOL, { action: "agents" });
        const lines = textOf(result).split("\n");
        expect(lines).toContain(
          trusted
            ? "- shared (project): Project definition [default tools]"
            : "- shared (user): shared work [default tools]",
        );
        expect(lines).toContain("- empty (user): empty work [default tools]");
        expect(lines).toContain("- worker (user): worker work [openai/unique; high; tools: read]");
        expect(result.details).toEqual({ runs: [] });
        expect(result.structuredContent).toMatchObject({
          agents: expect.arrayContaining([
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
      },
    );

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
      expect(defaultEntry).toEqual({
        name: "default-tools",
        description: "default-tools work",
        scope: "user",
      });
      expect(defaultEntry).not.toHaveProperty("tools");
      expect(defaultEntry).not.toHaveProperty("role");
      expect(emptyEntry).toEqual({
        name: "no-tools",
        description: "no-tools work",
        scope: "user",
        tools: [],
      });
      expect(emptyEntry).not.toHaveProperty("role");
      expect(structured.diagnostics).toEqual(problems);
    });

    it("explains where agent files are loaded when none exist", async () => {
      vi.spyOn(agentDefinitions, "discoverAgents").mockReturnValue([]);
      const result = await h.execute(CONTROL_TOOL, { action: "agents" });
      expect(textOf(result)).toBe(
        `No agents. They are Markdown files in ${join(agentDir, "agents")} or, in a trusted project, .pi/agents/.`,
      );
      expect(result.details).toEqual({ runs: [] });
    });

    it("shows the agent in session lists and dispatch call previews", async () => {
      await restore([spec({ id: "saved", agent: "researcher", cwd })]);
      expect(textOf(await h.execute(CONTROL_TOOL, { action: "list" }))).toContain(
        "agent researcher",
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
        stub<Parameters<typeof render>[2]>({}),
      );
      expect(card.render(200).map((line) => stripVTControlCharacters(line).trimEnd())).toEqual([
        "subagent 2 runs",
        "  researcher inspect (agent researcher)",
        "  custom review (agent researcher)",
      ]);
    });
  });
});
