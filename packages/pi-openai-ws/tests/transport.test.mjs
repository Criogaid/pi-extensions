import { normalizeContext } from "#ai/utils/transcript";
import test from "node:test";
import assert from "node:assert/strict";
import { gateway } from "./server.mjs";
import extension from "../src/index.ts";
const user = (text) => ({ role: "user", content: text, timestamp: Date.now() });
async function setup(t) {
  const g = await gateway(t);
  let provider, shutdown, command;
  extension({
    registerProvider(name, config) {
      assert.equal(name, "openai");
      provider = config;
    },
    on(name, cb) {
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
  async function call(options = {}, context = {}) {
    const result = await provider
      .streamSimple(model, normalizeContext({ messages, ...context }), {
        ...opts,
        ...options,
      })
      .result();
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
  return { model, opts, messages, call, g, close, stats, provider };
}
test("cached transport respects JSON history, usage, request hooks and session cleanup", async (t) => {
  const { g, messages, call, close, stats } = await setup(t);
  const seen = [];
  const options = {
    onPayload: (body) => ({ ...body, metadata: { kind: "test" } }),
    onProviderStreamEvent: (e) => {
      seen.push(e.type);
    },
  };
  const first = await call(options);
  assert.equal(g.compression, "permessage-deflate");
  assert.equal(first.usage.input, 3);
  assert.equal(first.usage.output, 1);
  assert.ok(seen.includes("response.completed"));
  assert.equal(g.frames[0].metadata.kind, "test");
  assert.deepEqual(g.requests, [
    { path: "/v1/responses", auth: "Bearer sk-test", account: undefined },
  ]);
  messages.push(first, user("second"));
  await call(options);
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.frames[1].input.length, 1);
  assert.match(await stats(), /增量请求 1/);
  messages[0] = user("edited");
  await call(options);
  assert.equal(g.frames[2].previous_response_id, undefined);
  assert.equal(g.frames[2].input.length, 3);
  assert.equal(g.requests.length, 1);
  close(t.name);
  await call(options);
  assert.equal(g.requests.length, 2);
});
test("tool result continues on the same connection", async (t) => {
  const { g, messages, call } = await setup(t);
  g.tool = true;
  const tools = [
    {
      name: "lookup",
      description: "lookup by id",
      parameters: { type: "object", properties: { id: { type: "integer" } } },
    },
  ];
  const reply = await call({}, { tools });
  assert.equal(g.frames[0].tools[0].name, "lookup");
  const tool = reply.content.find((c) => c.type === "toolCall");
  assert.deepEqual(tool.arguments, { id: 42 });
  messages.push(reply, {
    role: "toolResult",
    toolCallId: tool.id,
    toolName: "lookup",
    content: [{ type: "text", text: "done" }],
    isError: false,
    timestamp: Date.now(),
  });
  await call({}, { tools });
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.frames[1].input.length, 1);
  assert.equal(g.frames[1].input[0].call_id, "call_1");
  assert.equal(g.frames[1].input[0].type, "function_call_output");
});
test("missing parent retries once with complete history", async (t) => {
  const { g, messages, call } = await setup(t);
  messages.push(await call(), user("next"));
  g.expire = true;
  const reply = await call();
  assert.equal(reply.responseId, "resp_3");
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.frames[2].previous_response_id, undefined);
  assert.equal(g.frames[2].input.length, 3);
  assert.equal(g.posts.length, 0);
});
test("partial output is never replayed over SSE", async (t) => {
  const { g, provider, model, opts, messages } = await setup(t);
  g.interrupt = true;
  const reply = await provider.streamSimple(model, { messages }, opts).result();
  assert.equal(reply.stopReason, "error");
  assert.equal(reply.content[0]?.text, "测试成功");
  assert.equal(g.posts.length, 0);
  assert.equal(g.frames.length, 1);
});
test("image input and changed tool definitions are sent in full", async (t) => {
  const { g, call, messages } = await setup(t);
  messages[0].content = [
    { type: "text", text: "image" },
    { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
  ];
  messages.push(await call(), user("continue"));
  assert.ok(g.frames[0].input[0].content.some((c) => c.type === "input_image"));
  await call(
    {},
    {
      tools: [
        {
          name: "lookup",
          description: "search",
          parameters: { type: "object", properties: {} },
        },
      ],
    },
  );
  assert.equal(g.frames[1].previous_response_id, undefined);
  assert.equal(g.frames[1].input.length, 3);
});
test("plain websocket reuses the socket and resends the full history", async (t) => {
  const { g, messages, call } = await setup(t);
  const options = { transport: "websocket" };
  messages.push(await call(options), user("second"));
  await call(options);
  assert.equal(g.requests.length, 1);
  assert.equal(g.frames[1].previous_response_id, undefined);
  assert.equal(g.frames[1].input.length, 3);
});
test("auto falls back before output and remembers the failure", async (t) => {
  const { g, call, stats } = await setup(t);
  g.reject = true;
  for (let i = 0; i < 2; i++)
    assert.equal((await call({ transport: "auto" })).responseId, "resp_99");
  assert.equal(g.requests.length, 1);
  assert.equal(g.posts.length, 2);
  assert.equal(g.posts[0].path, "/v1/responses");
  assert.match(await stats(), /SSE/);
});
test("explicit SSE uses the standard HTTP provider", async (t) => {
  const { g, call } = await setup(t);
  await call({ transport: "sse" });
  assert.equal(g.posts.length, 1);
  assert.equal(g.requests.length, 0);
});
test("connections are isolated by session, authentication and endpoint", async (t) => {
  const { g, call, model, close } = await setup(t);
  const other = await gateway(t);
  await call();
  await call({ apiKey: "sk-test-b" });
  await call({ sessionId: "other" });
  close("other");
  assert.equal(g.requests.length, 3);
  assert.equal(g.requests[1].auth, "Bearer sk-test-b");
  model.baseUrl = other.url;
  await call();
  assert.equal(other.requests.length, 1);
  assert.equal(other.frames[0].previous_response_id, undefined);
});
test("aborted requests do not retry over HTTP", async (t) => {
  const { g, call } = await setup(t);
  const result = await call({ signal: AbortSignal.abort() });
  assert.equal(result.stopReason, "aborted");
  assert.equal(g.posts.length, 0);
});
