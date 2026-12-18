import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ExtensionUIContext,
  RegisteredCommand,
  SessionEntry,
  Theme,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { type Mock, mock } from "node:test";
import type { MockTheme } from "./render/theme.testing.ts";

/** A captured `registerShortcut` registration (KeyId → handler). */
export interface CapturedShortcut {
  description?: string;
  handler: (ctx: unknown) => Promise<void> | void;
}

export interface CapturedPi {
  tools: Map<string, ToolDefinition>;
  commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>;
  /** Keyboard shortcuts registered via `pi.registerShortcut(keyId, opts)`. */
  shortcuts: Map<string, CapturedShortcut>;
  flags: Map<string, unknown>;
  events: Map<string, Array<(...args: unknown[]) => unknown>>;
  eventsEmitted: Map<string, unknown[]>;
  activeTools: string[];
  allTools: ToolInfo[];
}

export interface MockPi {
  pi: ExtensionAPI & { appendEntry: Mock<ExtensionAPI["appendEntry"]> };
  captured: CapturedPi;
}

export function createMockPi(options: Partial<ExtensionAPI> = {}): MockPi {
  const captured: CapturedPi = {
    tools: new Map(),
    commands: new Map(),
    shortcuts: new Map(),
    flags: new Map(),
    events: new Map(),
    eventsEmitted: new Map(),
    activeTools: [],
    allTools: [],
  };

  const pi = {
    registerTool: mock.fn((tool: ToolDefinition) => {
      captured.tools.set(tool.name, tool);
      if (!captured.activeTools.includes(tool.name)) captured.activeTools.push(tool.name);
    }),
    registerCommand: mock.fn(
      (name: string, cmd: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
        captured.commands.set(name, cmd);
      },
    ),
    registerShortcut: mock.fn((shortcut: string, opts: CapturedShortcut) => {
      captured.shortcuts.set(shortcut, opts);
    }),
    registerFlag: mock.fn((name: string, value: unknown) => {
      captured.flags.set(name, value);
    }),
    getFlag: mock.fn((name: string) => captured.flags.get(name)),
    on: mock.fn((event: string, handler: (...args: unknown[]) => unknown) => {
      const list = captured.events.get(event) ?? [];
      list.push(handler);
      captured.events.set(event, list);
    }),
    sendMessage: mock.fn(async () => {}),
    sendUserMessage: mock.fn(() => {}),
    exec: mock.fn(async () => ({ stdout: "", stderr: "", code: 0, killed: false })),
    getActiveTools: mock.fn(() => [...captured.activeTools]),
    setActiveTools: mock.fn((names: string[]) => {
      captured.activeTools = [...names];
    }),
    getAllTools: mock.fn(() => [...captured.allTools]),
    getThinkingLevel: mock.fn(() => "medium"),
    events: {
      emit: mock.fn((channel: string, data: unknown) => {
        const list = captured.eventsEmitted.get(channel) ?? [];
        list.push(data);
        captured.eventsEmitted.set(channel, list);
      }),
      on: mock.fn(() => () => {}),
    },
    getCommands: mock.fn(() => []),
    ...options,
    appendEntry: mock.fn<ExtensionAPI["appendEntry"]>(options.appendEntry),
  } as unknown as MockPi["pi"];

  return { pi, captured };
}

export interface MockUI {
  notify: Mock<ExtensionUIContext["notify"]>;
  confirm: Mock<ExtensionUIContext["confirm"]>;
  input: Mock<ExtensionUIContext["input"]>;
  select: Mock<ExtensionUIContext["select"]>;
  setWidget: Mock<ExtensionUIContext["setWidget"]>;
  setStatus: Mock<ExtensionUIContext["setStatus"]>;
  setWorkingMessage: Mock<ExtensionUIContext["setWorkingMessage"]>;
  setHiddenThinkingLabel: Mock<ExtensionUIContext["setHiddenThinkingLabel"]>;
  onTerminalInput: Mock<ExtensionUIContext["onTerminalInput"]>;
  pasteToEditor: Mock<ExtensionUIContext["pasteToEditor"]>;
  setEditorComponent: Mock<ExtensionUIContext["setEditorComponent"]>;
  /** Only present when a test passes one in; overlay renders fall back to the factory theme otherwise. */
  theme?: Theme | MockTheme;
}

export function createMockUI(
  overrides: Partial<Omit<ExtensionUIContext, "theme">> & { theme?: Theme | MockTheme } = {},
): MockUI {
  return {
    notify: mock.fn<ExtensionUIContext["notify"]>(),
    confirm: mock.fn<ExtensionUIContext["confirm"]>(async () => true),
    input: mock.fn<ExtensionUIContext["input"]>(async () => ""),
    select: mock.fn<ExtensionUIContext["select"]>(async () => undefined),
    setWidget: mock.fn<ExtensionUIContext["setWidget"]>(),
    setStatus: mock.fn<ExtensionUIContext["setStatus"]>(),
    setWorkingMessage: mock.fn<ExtensionUIContext["setWorkingMessage"]>(),
    setHiddenThinkingLabel: mock.fn<ExtensionUIContext["setHiddenThinkingLabel"]>(),
    onTerminalInput: mock.fn<ExtensionUIContext["onTerminalInput"]>(() => () => {}),
    pasteToEditor: mock.fn<ExtensionUIContext["pasteToEditor"]>(),
    setEditorComponent: mock.fn<ExtensionUIContext["setEditorComponent"]>(),
    ...overrides,
  } as unknown as MockUI;
}

export function createMockSessionManager(branch: SessionEntry[] = [], sessionId = "test-session") {
  return {
    getBranch: mock.fn(() => branch),
    getEntries: mock.fn(() => branch),
    getLeafId: mock.fn(() => (branch.length ? branch[branch.length - 1].id : null)),
    getSessionFile: mock.fn(() => "/tmp/test-session.jsonl"),
    getSessionId: mock.fn(() => sessionId),
  };
}

export function createMockModelRegistry(models: Model<Api>[] = []) {
  return {
    find: mock.fn((provider: string, id: string) =>
      models.find((m) => m.provider === provider && m.id === id),
    ),
    getAvailable: mock.fn(() => [...models]),
    getApiKeyAndHeaders: mock.fn(async () => ({ ok: true, apiKey: "test-key", headers: {} })),
  };
}

export interface MockCtxOptions {
  hasUI?: boolean;
  /** Host mode advertised by the context, such as "rpc". */
  mode?: string;
  cwd?: string;
  model?: Model<Api>;
  branch?: SessionEntry[];
  models?: Model<Api>[];
  ui?: Partial<ExtensionUIContext>;
  /** Session id the ctx advertises via `sessionManager.getSessionId()`. Defaults to "test-session". */
  sessionId?: string;
}

export type MockCtx = ExtensionToolContext & {
  ui: ExtensionUIContext & MockUI;
  sessionManager: ReturnType<typeof createMockSessionManager>;
};

export function createMockCtx(opts: MockCtxOptions = {}): MockCtx {
  return {
    hasUI: opts.hasUI ?? false,
    mode: opts.mode,
    cwd: opts.cwd ?? "/tmp/test-cwd",
    model: opts.model,
    ui: createMockUI(opts.ui),
    sessionManager: createMockSessionManager(opts.branch ?? [], opts.sessionId),
    modelRegistry: createMockModelRegistry(opts.models ?? []),
    isIdle: mock.fn(() => true),
    tools: [],
    executeTool: mock.fn(async () => {
      throw new Error("executeTool is not available in tests");
    }),
  } as unknown as MockCtx;
}
