import { normalizeContext } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { gateway } from "./server.mjs";
import extension from "../src/index.ts";
export const user = (text) => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});
export async function setup(t) {
  const g = await gateway(t);
  let provider, shutdown, command;
  const hooks = new Map();
  extension({
    registerProvider(name, config) {
      assert.equal(name, "openai");
      provider = config;
    },
    on(name, cb) {
      hooks.set(name, cb);
      if (name === "session_shutdown") shutdown = cb;
    },
    registerCommand(name, def) {
      assert.equal(name, "ws");
      command = def;
    },
  });
  const model = {
    provider: "openai",
    api: provider.api,
    baseUrl: g.url,
    id: "gpt-6.3-astra",
    name: "local",
    input: ["text", "image"],
    reasoning: false,
    contextWindow: 400000,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const opts = {
    apiKey: "sk-test",
    transport: "websocket-cached",
    sessionId: t.name,
    signal: AbortSignal.timeout(8000),
  };
  const messages = [user("first")];
  const close = (id) =>
    shutdown({}, { sessionManager: { getSessionId: () => id } });
  t.after(() => close(t.name));
  function stream(options = {}, context = {}) {
    return provider.streamSimple(
      model,
      normalizeContext({ messages, ...context }),
      {
        ...opts,
        ...options,
      },
    );
  }
  function request(options, context) {
    return stream(options, context).result();
  }
  async function call(options, context) {
    const result = await request(options, context);
    assert.notEqual(result.stopReason, "error", result.errorMessage);
    return result;
  }
  async function stats() {
    let text;
    await command.handler("", {
      sessionManager: { getSessionId: () => t.name },
      ui: {
        notify: (s) => {
          text = s;
        },
      },
    });
    return text;
  }
  const lifecycle = (name) =>
    hooks.get(name)?.(
      {},
      { sessionManager: { getSessionId: () => t.name }, model },
    );
  return { model, messages, call, request, stream, g, close, stats, lifecycle };
}
