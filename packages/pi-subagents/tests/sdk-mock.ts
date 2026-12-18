import { basename } from "node:path";
import type {
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  DefaultResourceLoader,
  ExtensionAPI,
  ExtensionError,
  ExtensionFactory,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { vi } from "vitest";
import { type assistant, model, stub } from "./fixtures.js";

const { calculateContextTokens } = await vi.importActual<
  typeof import("@earendil-works/pi-coding-agent")
>("@earendil-works/pi-coding-agent");

export type MockTool = Pick<
  ToolDefinition<TSchema, unknown, unknown>,
  "name" | "label" | "description" | "parameters" | "outputSchema" | "execute" | "exposure"
>;
type ToolInfo = ReturnType<AgentSession["getAllTools"]>[number];
export const trustGet = vi.fn<ProjectTrustStore["get"]>(() => null);

export class MockResourceLoader {
  readonly tools = new Map<string, MockTool>();
  readonly toolInfo = new Map<string, ToolInfo>();
  readonly resourceHooks = new Set<() => void>();
  readonly registerTool = vi.fn((tool: MockTool) => {
    this.tools.set(tool.name, tool);
  });
  constructor(readonly options: ConstructorParameters<typeof DefaultResourceLoader>[0]) {}
  readonly reload = vi.fn(async () => {
    for (const entry of this.options?.extensionFactories ?? []) {
      if (typeof entry === "function") throw new Error("Expected a named extension factory");
      if (entry.builtin && this.options?.disabledBuiltinExtensions?.includes(entry.name)) continue;
      const path = entry.builtin ? `builtin:${entry.name}` : `<inline:${entry.name}>`;
      await entry.factory(
        stub<ExtensionAPI>({
          on: (event, handler) => {
            if (event !== "resources_discover") throw new Error(`Unexpected mock event ${event}`);
            const discover = () => {
              Reflect.apply(handler, undefined, [
                { type: "resources_discover", reason: "startup", cwd: this.options?.cwd },
              ]);
            };
            this.resourceHooks.add(discover);
            return () => this.resourceHooks.delete(discover);
          },
          registerTool: (tool) => {
            this.registerTool(tool);
            this.toolInfo.set(tool.name, {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              exposure: tool.exposure ?? "direct",
              sourceInfo: stub<ToolInfo["sourceInfo"]>({ path }),
            });
          },
        }),
      );
    }
  });
}

type SessionSurface = Pick<
  AgentSession,
  | "messages"
  | "sessionFile"
  | "prompt"
  | "steer"
  | "clearQueue"
  | "subscribe"
  | "abort"
  | "dispose"
  | "bindExtensions"
  | "setSessionName"
  | "setModel"
  | "setThinkingLevel"
  | "setActiveToolsByName"
  | "getAllTools"
  | "getContextUsage"
>;

export class MockAgentSession implements SessionSurface {
  readonly messages: AgentSession["messages"] = [];
  readonly listeners = new Set<Parameters<AgentSession["subscribe"]>[0]>();
  readonly extensionErrors = new Set<(error: ExtensionError) => void>();
  readonly extensionRunner = {
    emit: vi.fn<(event: Parameters<AgentSession["extensionRunner"]["emit"]>[0]) => Promise<void>>(
      async () => {},
    ),
    onError: vi.fn<AgentSession["extensionRunner"]["onError"]>((listener) => {
      this.extensionErrors.add(listener);
      return () => {
        this.extensionErrors.delete(listener);
      };
    }),
  };
  private complete: (() => void) | undefined;
  constructor(
    readonly sessionFile: string | undefined,
    readonly tools = new Map<string, MockTool>(),
    readonly toolInfo = new Map<string, ToolInfo>(),
  ) {}
  readonly prompt = vi.fn<AgentSession["prompt"]>(
    () =>
      new Promise<void>((resolve) => {
        this.complete = resolve;
      }),
  );
  readonly steer = vi.fn<AgentSession["steer"]>(async () => "queued");
  readonly clearQueue = vi.fn<AgentSession["clearQueue"]>(() => ({ steering: [], followUp: [] }));
  readonly subscribe = vi.fn<AgentSession["subscribe"]>((listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  });
  readonly abort = vi.fn<AgentSession["abort"]>(async () => {
    this.finish();
  });
  readonly dispose = vi.fn<AgentSession["dispose"]>();
  readonly bindExtensions = vi.fn<AgentSession["bindExtensions"]>(async () => {});
  readonly setSessionName = vi.fn<AgentSession["setSessionName"]>();
  readonly setModel = vi.fn<AgentSession["setModel"]>(async () => {});
  readonly setThinkingLevel = vi.fn<AgentSession["setThinkingLevel"]>();
  readonly setActiveToolsByName = vi.fn<AgentSession["setActiveToolsByName"]>();
  readonly getAllTools = vi.fn<AgentSession["getAllTools"]>(() => [...this.toolInfo.values()]);
  readonly getContextUsage = vi.fn<AgentSession["getContextUsage"]>(() => {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index];
      if (
        message.role !== "assistant" ||
        message.stopReason === "error" ||
        message.stopReason === "aborted" ||
        !message.usage
      ) {
        continue;
      }
      const tokens = calculateContextTokens(message.usage);
      const { contextWindow } = model();
      return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
    }
    return undefined;
  });

  emit(event: AgentSessionEvent): void {
    if (event.type === "message_end") this.messages.push(event.message);
    for (const listener of this.listeners) listener(event);
  }

  endTurn(message: ReturnType<typeof assistant>): void {
    this.emit({ type: "message_end", message });
    this.emit({ type: "turn_end", message, toolResults: [] });
  }

  finish(message?: ReturnType<typeof assistant>): void {
    if (!this.complete) throw new Error("Cannot finish a session before prompt starts");
    if (message) this.endTurn(message);
    this.complete();
    this.complete = undefined;
  }
}

export const sessions: MockAgentSession[] = [];
const manager = (file?: string) =>
  stub<SessionManager>({
    getSessionId: () => (file ? basename(file, ".jsonl") : ""),
    getSessionFile: () => file,
    getBranch: () => [],
  });

export const sdk = {
  AgentSession: MockAgentSession,
  createAgentSession: vi.fn(async (options: CreateAgentSessionOptions = {}) => {
    const loader = options.resourceLoader;
    if (!(loader instanceof MockResourceLoader))
      throw new Error("Expected the mock resource loader");
    const session = new MockAgentSession(
      options.sessionManager?.getSessionFile(),
      loader.tools,
      loader.toolInfo,
    );
    session.bindExtensions.mockImplementation(async () => {
      for (const discover of loader.resourceHooks) discover();
    });
    sessions.push(session);
    return { session };
  }),
  createCodemodeExtension: vi.fn(
    (): ExtensionFactory => (pi) => {
      pi.registerTool({
        name: "codemode",
        label: "Codemode",
        description: "Run a script",
        parameters: Type.Object({ code: Type.String() }),
        execute: async () => ({ content: [], details: {} }),
      });
    },
  ),
  createToolSearchExtension: vi.fn(
    (): ExtensionFactory => (pi) => {
      pi.registerTool({
        name: "tool_search",
        label: "Tool search",
        description: "Find tools",
        parameters: Type.Object({ query: Type.String() }),
        execute: async () => ({ content: [], details: {} }),
      });
    },
  ),
  getAgentDir: vi.fn(() => "/agent"),
  hasTrustRequiringProjectResources: vi.fn((_cwd: string) => false),
  ProjectTrustStore: vi.fn(
    class {
      constructor(readonly agentDir: string) {}
      readonly get = trustGet;
    },
  ),
  SettingsManager: { create: vi.fn(() => stub<SettingsManager>({})) },
  SessionManager: {
    open: vi.fn((file: string) => manager(file)),
    create: vi.fn((_cwd: string, dir: string, options: { id: string }) =>
      manager(`${dir}/${options.id}.jsonl`),
    ),
    inMemory: vi.fn(() => manager()),
  },
  DefaultResourceLoader: vi.fn(MockResourceLoader),
};
