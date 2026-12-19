import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionToolContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { mock } from "node:test";
import type { Host } from "./pi/session.ts";
import type { SessionSpec } from "./pi/spec.ts";

export function stub<T extends object>(members: Partial<T>): T {
  // SDK objects have unrelated members; fail immediately if the tested path needs an unmocked one.
  return new Proxy(members, {
    get(target, key) {
      if (!Reflect.has(target, key)) throw new Error(`Unmocked SDK member: ${String(key)}`);
      return Reflect.get(target, key);
    },
  }) as T;
}

export function model(id = "unique", provider = "openai"): Model<Api> {
  return {
    id,
    provider,
    name: id,
    api: "openai-completions",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    contextWindow: 10000,
    maxTokens: 1000,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  };
}

export function modelRegistry(models = [model()]) {
  const methods = {
    find: mock.fn<ModelRegistry["find"]>((provider, id) =>
      models.find((m) => m.provider === provider && m.id === id),
    ),
    getAvailable: mock.fn(() => models),
  };
  return stub<ModelRegistry & typeof methods>(methods);
}

export function parentContext(overrides: Partial<ExtensionToolContext> = {}): ExtensionToolContext {
  return stub<ExtensionToolContext>({
    cwd: "/workspace",
    model: model(),
    modelRegistry: modelRegistry(),
    isProjectTrusted: () => true,
    signal: undefined,
    sessionManager: stub<ExtensionToolContext["sessionManager"]>({
      getSessionId: () => "parent-session",
      getSessionFile: () => undefined,
      getSessionDir: () => "/sessions",
      getBranch: () => [],
    }),
    tools: [],
    executeTool: mock.fn<ExtensionToolContext["executeTool"]>(async (name) => ({
      toolCall: { type: "toolCall", id: "parent-call/1", name, arguments: {} },
      result: { content: [{ type: "text", text: "Parent result" }], details: {} },
      isError: false,
    })),
    ...overrides,
  });
}

export function host(overrides: Partial<Host> = {}): Host {
  return {
    modelRegistry: modelRegistry(),
    cwd: "/workspace",
    projectTrusted: true,
    parentSessionDir: "/sessions",
    builtins: { codemode: false, toolSearch: false },
    parent: parentContext(),
    excludedExtensions: [],
    ...overrides,
  };
}

export function spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    id: "saved-id",
    name: "scout",
    cwd: "/workspace",
    tools: ["read"],
    model: "openai/unique",
    thinking: "low",
    ...overrides,
  };
}

export function usage(multiplier = 1): Usage {
  return {
    input: 10 * multiplier,
    output: 20 * multiplier,
    cacheRead: 30 * multiplier,
    cacheWrite: 40 * multiplier,
    totalTokens: 100 * multiplier,
    cost: {
      input: multiplier,
      output: 2 * multiplier,
      cacheRead: 3 * multiplier,
      cacheWrite: 4 * multiplier,
      total: 10 * multiplier,
    },
  };
}

export function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Task complete" }],
    api: "openai-completions",
    provider: "openai",
    model: "unique",
    usage: usage(),
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}
