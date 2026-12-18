import {
  normalizeContext,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { gateway } from "./server.testing.ts";
import extension from "./index.ts";

type ProviderConfig = Parameters<ExtensionAPI["registerProvider"]>[1];
type TestHook = (
  event: object,
  ctx: { sessionManager: { getSessionId(): string }; model?: Model<"openai-responses"> },
) => void;

export const user = (text: string): UserMessage => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});
export async function setup(t: TestContext) {
  const g = await gateway(t);
  let provider: ProviderConfig | undefined;
  let shutdown: TestHook | undefined;
  let command: Pick<RegisteredCommand, "handler"> | undefined;
  const hooks = new Map<string, TestHook>();
  extension({
    registerProvider(name: string, config: ProviderConfig) {
      assert.equal(name, "openai");
      provider = config;
    },
    on(name: string, cb: TestHook) {
      hooks.set(name, cb);
      if (name === "session_shutdown") shutdown = cb;
    },
    registerCommand(name: string, def: Pick<RegisteredCommand, "handler">) {
      assert.equal(name, "ws");
      command = def;
    },
  } as unknown as ExtensionAPI); // Only the host methods used by this extension are mocked.
  assert.ok(provider?.streamSimple);
  assert.equal(provider.api, "openai-responses");
  assert.ok(shutdown);
  assert.ok(command);
  const streamSimple = provider.streamSimple;
  const shutdownHook = shutdown;
  const registeredCommand = command;
  const model: Model<"openai-responses"> = {
    provider: "openai",
    api: "openai-responses",
    baseUrl: g.url,
    id: "gpt-6.3-astra",
    name: "local",
    input: ["text", "image"],
    reasoning: false,
    contextWindow: 400000,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const opts: SimpleStreamOptions = {
    apiKey: "sk-test",
    transport: "websocket-cached",
    sessionId: t.name,
    signal: AbortSignal.timeout(8000),
  };
  const messages: Message[] = [user("first")];
  const close = (id: string) => shutdownHook({}, { sessionManager: { getSessionId: () => id } });
  t.after(() => close(t.name));
  function stream(options: SimpleStreamOptions = {}, context: Partial<Context> = {}) {
    return streamSimple(model, normalizeContext({ messages, ...context }), {
      ...opts,
      ...options,
    });
  }
  function request(options?: SimpleStreamOptions, context?: Partial<Context>) {
    return stream(options, context).result();
  }
  async function call(options?: SimpleStreamOptions, context?: Partial<Context>) {
    const result = await request(options, context);
    assert.notEqual(result.stopReason, "error", result.errorMessage ?? "");
    return result;
  }
  async function stats() {
    let text: string | undefined;
    await registeredCommand.handler("", {
      sessionManager: { getSessionId: () => t.name },
      ui: {
        notify: (s: string) => {
          text = s;
        },
      },
    } as Parameters<RegisteredCommand["handler"]>[1]); // Minimal command context for /ws.
    assert.ok(text !== undefined);
    return text;
  }
  const lifecycle = (name: string) =>
    hooks.get(name)?.({}, { sessionManager: { getSessionId: () => t.name }, model });
  return { model, messages, call, request, stream, g, close, stats, lifecycle };
}
