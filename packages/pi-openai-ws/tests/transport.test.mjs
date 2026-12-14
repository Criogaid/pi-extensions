import { normalizeContext } from "#ai/utils/transcript";
import test from "node:test";
import assert from "node:assert/strict";
import { gateway } from "./server.mjs";
import extension from "../src/index.ts";
const user = (text) => ({ role: "user", content: text, timestamp: Date.now() });
async function setup(t) {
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
  function request(options = {}, context = {}) {
    return provider
      .streamSimple(model, normalizeContext({ messages, ...context }), {
        ...opts,
        ...options,
      })
      .result();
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
  return { model, messages, call, request, g, close, stats, lifecycle };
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
for (const source of ["handshake", "metadata"])
  test("turn state from " + source + " is scoped to one run", async (t) => {
    const { g, call, messages, lifecycle } = await setup(t);
    const responses = [];
    const options = { onResponse: (r) => responses.push(r) };
    lifecycle("agent_start");
    if (source === "handshake") g.turnState = "first";
    g.metadata = source === "metadata" ? "first" : "ignored";
    messages.push(await call(options), user("next"));
    g.metadata = "later";
    messages.push(await call(options), user("again"));
    assert.equal(g.frames[1].client_metadata?.["x-codex-turn-state"], "first");
    assert.equal(g.frames[1].previous_response_id, "resp_1");
    lifecycle("agent_settled");
    lifecycle("agent_start");
    await call(options);
    assert.equal(
      g.frames[2].client_metadata?.["x-codex-turn-state"],
      undefined,
    );
    assert.equal(g.frames[2].previous_response_id, "resp_2");
    assert.equal(responses.length, 1);
    assert.equal(responses[0].status, 101);
    assert.equal(responses[0].headers["x-models-etag"], "test-etag");
  });
test("upload counters match the receiving socket and UTF-8 sizes", async (t) => {
  const { g, call, messages, stats } = await setup(t);
  messages[0] = user("重复数据".repeat(10000));
  const one = await call();
  const payload = Buffer.byteLength(JSON.stringify(g.frames[0]));
  const wire = g.written;
  assert.ok(wire > 0 && wire < payload);
  assert.ok((await stats()).includes(`上次上行 ${payload} B → ${wire} B`));
  messages.push(one, user("next"));
  await call();
  const result = await stats();
  assert.ok(result.includes("permessage-deflate"));
  assert.ok(
    result.includes(
      `累计上行 ${payload + Buffer.byteLength(JSON.stringify(g.frames[1]))} B → ${wire + g.written} B`,
    ),
  );
});
test("explicit turn state travels on frames without reconnecting", async (t) => {
  const { g, call, messages } = await setup(t);
  for (const token of ["a", "b"])
    messages.push(
      await call({ headers: { "X-Codex-Turn-State": token } }),
      user("next"),
    );
  assert.equal(g.handshakeTurnState, undefined);
  assert.equal(g.requests.length, 1);
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.frames[1].client_metadata["x-codex-turn-state"], "b");
});
test("tool result continues on the same connection", async (t) => {
  const { g, messages, call } = await setup(t);
  g.toolFrame = 1;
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
for (const options of [{}, { maxRetries: 1 }]) {
  test(`missing parent retries once with complete history at maxRetries=${options.maxRetries}`, async (t) => {
    const { g, messages, call } = await setup(t);
    messages.push(await call(), user("next"));
    g.expire = true;
    const reply = await call(options);
    assert.equal(reply.responseId, "resp_3");
    assert.equal(g.frames.length, 3);
    assert.equal(g.frames[1].previous_response_id, "resp_1");
    assert.equal(g.frames[2].previous_response_id, undefined);
    assert.equal(g.frames[2].input.length, 3);
    assert.equal(g.posts.length, 0);
  });
}

test("zero retries returns a missing parent error after one generation frame", async (t) => {
  const { g, messages, call, request } = await setup(t);
  messages.push(await call(), user("next"));
  g.expire = true;
  const reply = await request({ maxRetries: 0 });
  assert.equal(g.frames.length, 2);
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.posts.length, 0);
  assert.equal(reply.stopReason, "error");
  assert.match(reply.errorMessage, /missing parent/);
  await call({ maxRetries: 0 });
  assert.equal(g.frames[2].previous_response_id, undefined);
  assert.equal(g.frames[2].input.length, 3);
});

test("a rejected reconnect after a missing parent leaves one HTTP send at maxRetries=1", async (t) => {
  const { g, call, messages } = await setup(t);
  messages.push(await call(), user("next"));
  g.expire = true;
  g.reject = true;
  assert.equal((await call({ maxRetries: 1 })).responseId, "resp_99");
  assert.equal(g.frames.length, 2);
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.requests.length, 2);
  assert.equal(g.posts.length, 1);
  assert.equal(g.posts[0].body.previous_response_id, undefined);
  assert.equal(g.posts[0].body.input.length, 3);
});

for (const [options, expectedFrames, expectedPosts] of [
  [{ maxRetries: 0 }, 1, 0],
  [{ maxRetries: 1 }, 2, 0],
  [{ maxRetries: 2 }, 2, 1],
  [{}, 2, 1],
]) {
  test(`a connection limit spends the shared budget at maxRetries=${options.maxRetries}`, async (t) => {
    const { g, request } = await setup(t);
    g.onFrame = (socket) => {
      socket.send(
        JSON.stringify({
          type: "error",
          error: {
            code: "websocket_connection_limit_reached",
            message: "connection limit",
          },
        }),
      );
      return true;
    };
    const reply = await request(options);
    assert.equal(g.frames.length, expectedFrames);
    assert.equal(g.posts.length, expectedPosts);
    if (expectedPosts > 0) {
      assert.equal(reply.responseId, "resp_99");
    } else {
      assert.equal(reply.stopReason, "error");
      assert.match(reply.errorMessage, /connection limit/);
    }
    if (options.maxRetries === 0) {
      // The next request can still use WS after a single connection-limit error.
      await request(options);
      assert.equal(g.frames.length, 2);
      assert.equal(g.posts.length, 0);
    }
  });
}

test("zero retries prevents HTTP replay after a WS frame and retains session fallback", async (t) => {
  const { g, request } = await setup(t);
  g.onFrame = (socket) => {
    socket.close(1011, "before output");
    return true;
  };
  const reply = await request({ maxRetries: 0 });
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
  assert.equal(reply.stopReason, "error");
  assert.match(reply.errorMessage, /before output/);

  assert.equal((await request({ maxRetries: 0 })).responseId, "resp_99");
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 1);

  assert.equal((await request({ sessionId: undefined })).responseId, "resp_99");
  assert.equal(g.frames.length, 2);
  assert.equal(g.posts.length, 2);
});

for (const [options, expectedPosts] of [
  [{ maxRetries: 1 }, 1],
  [{ maxRetries: 2 }, 2],
  [{}, 1],
]) {
  test(`HTTP retries use the budget left after a WS frame at maxRetries=${options.maxRetries}`, async (t) => {
    const { g, request } = await setup(t);
    g.onFrame = (socket) => {
      socket.close(1011, "before output");
      return true;
    };
    g.onPost = (response) => {
      if (g.posts.length > 1) return false;
      response.writeHead(503, { "retry-after-ms": "0" });
      response.end("fixture unavailable");
      return true;
    };
    const reply = await request(options);
    assert.equal(g.frames.length, 1);
    assert.equal(g.posts.length, expectedPosts);
    if (expectedPosts === 1) {
      assert.equal(reply.stopReason, "error");
      assert.match(reply.errorMessage, /fixture unavailable/);
    } else {
      assert.equal(reply.responseId, "resp_99");
    }
  });
}

test("partial output is never replayed over SSE", async (t) => {
  const { g, request } = await setup(t);
  g.interrupt = true;
  const reply = await request({ maxRetries: 2 });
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
test("a failed handshake leaves the initial HTTP attempt available with zero retries", async (t) => {
  const { g, call, stats } = await setup(t);
  g.reject = true;
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await call({ transport: "auto", maxRetries: 0 })).responseId,
      "resp_99",
    );
  assert.equal(g.frames.length, 0);
  assert.equal(g.requests.length, 1);
  assert.equal(g.posts.length, 2);
  assert.equal(g.posts[0].path, "/v1/responses");
  assert.match(await stats(), /SSE/);
});
test("a gateway error wins over a close and is not retried", async (t) => {
  const { g, request } = await setup(t);
  g.earlyError = true;
  const result = await request({ maxRetries: 2 });
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /fixture rejected/);
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});
test("a failed handshake observer does not duplicate a request", async (t) => {
  const { g, request } = await setup(t);
  const reply = await request({
    maxRetries: 2,
    onResponse() {
      throw new Error("observer failure");
    },
  });
  assert.equal(reply.stopReason, "error");
  assert.equal(g.frames.length, 0);
  assert.equal(g.posts.length, 0);
});
test("in-turn SSE inherits WS routing only under the same credentials", async (t) => {
  const { g, call, lifecycle } = await setup(t);
  lifecycle("agent_start");
  g.metadata = "routing";
  await call();
  await call({ transport: "sse" });
  await call({ transport: "sse", apiKey: "sk-other" });
  assert.deepEqual(
    g.posts.map((p) => p.turnState),
    ["routing", undefined],
  );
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
  const result = await call({ signal: AbortSignal.abort(), maxRetries: 2 });
  assert.equal(result.stopReason, "aborted");
  assert.equal(g.frames.length, 0);
  assert.equal(g.posts.length, 0);
});
