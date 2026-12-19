import test from "node:test";
import assert from "node:assert/strict";
import { setup, user } from "../../setup.testing.ts";
import type {
  ProviderResponse,
  SimpleStreamOptions,
  TextContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import { events, type WireObject } from "../../server.testing.ts";

const lookup = {
  name: "lookup",
  description: "lookup by id",
  parameters: { type: "object", properties: { id: { type: "integer" } } },
};

for (const scenario of ["off", "low", "mid-session change", "inline tools", "replacement"]) {
  test(`full WS payload matches Pi SSE for ${scenario}`, async (t) => {
    const { g, model, messages, call } = await setup(t);
    model.reasoning = true;
    model.thinkingLevelMap = { off: "disabled" };
    model.compat = {
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
      supportsAdditionalTools: scenario === "inline tools",
      supportsStrictMode: scenario === "inline tools",
      supportsExplicitPromptCacheMode: scenario === "low",
    };
    model.samplingParams = { top_p: 0.7 };
    model.samplingParamsByThinkingLevel = { high: { temperature: 0.2 } };
    messages[0].content = [
      { type: "text", text: "describe" },
      { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
    ];
    const context = { systemPrompt: "act", tools: [lookup] };
    if (scenario === "mid-session change")
      messages.push(await call({ reasoning: "low" }, context), user("switch"));
    const received: [symbol[], unknown][] = [];
    const options: SimpleStreamOptions = {
      cacheRetention: "long",
      reasoning: scenario === "off" ? undefined : scenario === "low" ? "low" : "high",
      samplingParams: { custom_value: 42 },
      async onPayload(body, target) {
        assert.equal(target, model);
        received.push([Object.getOwnPropertySymbols(body), structuredClone(body)]);
        if (scenario === "replacement")
          return {
            model: (body as WireObject).model,
            stream: true,
            input: "replacement",
            metadata: { by: "hook" },
          };
      },
    };
    const direct = await call({ ...options, transport: "sse" }, context);
    const ws = await call({ ...options, transport: "websocket" }, context);
    assert.equal(received.length, 2);
    assert.deepEqual(received[1], received[0]);
    assert.equal(ws.providerThinkingLevel, direct.providerThinkingLevel);
    assert.equal(g.posts.length, 1);
    const { type, ...body } = g.frames.at(-1)!;
    assert.equal(type, "response.create");
    assert.deepEqual(body, g.posts[0].body);
  });
}

for (const [timeoutMs, override] of [[undefined], [4200], [5000, "custom"]] as const)
  test(`fallback forwards the SDK URL, headers and serialized body at timeoutMs=${timeoutMs}`, async (t) => {
    const { g, model, call } = await setup(t);
    model.baseUrl += "?tenant=test";
    model.compat = { sessionAffinityFormat: "openrouter" };
    if (override) model.headers = { "X-Stainless-Timeout": override };
    const requests: {
      url: string;
      method?: string;
      headers: Record<string, string>;
      body: unknown;
    }[] = [];
    let payloadCalls = 0;
    const options: SimpleStreamOptions = {
      timeoutMs,
      headers: { "x-custom": "from caller", "OpenAI-Beta": "custom-beta" },
      onPayload: (body) => {
        payloadCalls++;
        return { ...(body as WireObject), metadata: { caller: "hook" } };
      },
      fetch: async (url, init) => {
        requests.push({
          url: String(url),
          method: init!.method,
          headers: Object.fromEntries(new Headers(init!.headers)),
          body: init!.body,
        });
        return fetch(url, init);
      },
    };
    await call({ ...options, transport: "sse" });
    g.reject = true;
    await call(options);
    assert.equal(g.requests.length, 1);
    assert.equal(g.requests[0].path, g.posts[0].path);
    assert.equal(requests.length, 2);
    assert.equal(payloadCalls, 2);
    assert.deepEqual(requests[1], requests[0]);
    assert.equal(g.headers!["x-session-id"], t.name);
    assert.equal(g.headers!["session-id"], undefined);
  });

test("changing request IDs and SDK metadata leaves the same WS available for continuation", async (t) => {
  const { g, messages, call } = await setup(t);
  for (const id of ["a", "b"]) {
    messages.push(
      await call({
        headers: {
          "x-client-request-id": id,
          "x-request-id": id,
          "x-stainless-custom": id,
          originator: "caller",
          "content-length": "12",
        },
      }),
      user("next"),
    );
  }
  assert.equal(g.requests.length, 1);
  assert.equal(g.headers!.originator, "caller");
  assert.equal(g.headers!["x-client-request-id"], "a");
  assert.equal(g.headers!["x-stainless-custom"], undefined);
  assert.equal(g.headers!["content-length"], undefined);
  assert.equal(g.frames[1].previous_response_id, "resp_1");
});

test("SDK authorization headers work without an API key and isolate connections", async (t) => {
  const { g, call } = await setup(t);
  for (const id of ["a", "b"])
    await call({
      apiKey: undefined,
      headers: { authorization: "Bearer test-" + id },
    });
  assert.deepEqual(
    g.requests.map((r) => r.auth),
    ["Bearer test-a", "Bearer test-b"],
  );
});

test("turn routing follows the SDK credentials including header-only auth", async (t) => {
  const { g, call, lifecycle } = await setup(t);
  lifecycle("agent_start");
  const headers = { authorization: "Bearer first" };
  g.metadata = "routing";
  await call({ apiKey: undefined, headers });
  g.metadata = undefined;
  await call({ apiKey: undefined, headers, transport: "sse" });
  assert.equal(g.posts[0].turnState, "routing");
  await call({ headers: { authorization: "Bearer second" } });
  assert.equal(g.frames[1].client_metadata, undefined);
  g.metadata = "second";
  await call({ headers: { authorization: "Bearer second" } });
  await call({ headers: { authorization: "Bearer third" }, transport: "sse" });
  assert.equal(g.posts[1].turnState, undefined);
});

test("gateway headers use Pi identity, session correlation, caller overrides and no SDK headers", async (t) => {
  const { g, call, model } = await setup(t);
  model.headers = { "X-Model": "model", "X-Remove": "old" };
  await call({
    identity: { userAgent: { custom: "pi-test" } },
    headers: {
      "x-remove": null,
      "x-model": "custom",
      "X-Codex-Turn-State": "route",
    },
    toolChoice: "none",
  });
  const headers = g.headers!;
  assert.equal(headers["user-agent"], "pi-test");
  assert.equal(headers["openai-beta"], "responses_websockets=2026-02-06");
  assert.equal(headers.originator, "pi");
  assert.equal(headers["session-id"], t.name);
  assert.equal(headers["x-client-request-id"], headers["session-id"]);
  assert.equal(headers.authorization, "Bearer sk-test");
  assert.equal(headers["x-model"], "custom");
  assert.ok(!Object.keys(headers).some((k) => k.startsWith("x-stainless-")));
  for (const key of ["x-remove", "x-codex-turn-state", "content-type", "content-length", "accept"])
    assert.equal(headers[key], undefined);
  assert.equal(g.frames[0].client_metadata["x-codex-turn-state"], "route");
  assert.equal(g.frames[0].tool_choice, "none");
});

test("null turn override suppresses routing on frames and HTTP fallback", async (t) => {
  const { g, call, lifecycle } = await setup(t);
  lifecycle("agent_start");
  g.metadata = "first";
  await call();
  const headers = { "X-Codex-Turn-State": null };
  await call({ headers });
  assert.equal(g.frames[1].client_metadata, undefined);
  g.onFrame = (ws) => {
    ws.close(1009);
    return true;
  };
  await call({ headers });
  await call();
  assert.deepEqual(
    g.posts.map((p) => p.turnState),
    [undefined, "first"],
  );
});

for (const fallback of [false, true])
  test(`response.done retains endTurn and raw callback order over ${fallback ? "HTTP" : "WS"}`, async (t) => {
    const { g, call } = await setup(t);
    const all: WireObject[] = events(1);
    all.at(-1)!.type = "response.done";
    all.at(-1)!.response.end_turn = fallback;
    const seen: unknown[] = [];
    g.reject = fallback;
    g.onPost = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const data = all.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join("");
      const split = data.indexOf("response.done") + 4;
      res.write(data.slice(0, split));
      setImmediate(() => res.end(data.slice(split) + "data: [DONE]\r\n\r\n"));
      return true;
    };
    g.onFrame = (ws) => {
      for (const e of all) ws.send(JSON.stringify(e));
      return true;
    };
    const reply = await call({
      onResponse: (r) => {
        seen.push(r.status);
      },
      onProviderStreamEvent: async (e) => {
        await Promise.resolve();
        seen.push(e);
      },
    });
    assert.equal(reply.endTurn, fallback);
    assert.equal(reply.responseId, "resp_1");
    assert.deepEqual(seen, [fallback ? 200 : 101, ...all]);
  });

test("Pi shrinking max_output_tokens near the context limit keeps the delta", async (t) => {
  const { model, g, call, messages } = await setup(t);
  model.contextWindow = 10_000;
  messages.push(await call(), user("more text ".repeat(1600)));
  await call();
  const [first, next] = g.frames;
  assert.ok(next.max_output_tokens > 0 && next.max_output_tokens < first.max_output_tokens);
  assert.equal(next.previous_response_id, "resp_1");
  assert.equal(next.input.length, 1);
});

test("a compaction trigger without max_output_tokens continues the previous response", async (t) => {
  const { g, call, messages } = await setup(t);
  messages.push(await call());
  const trigger = { type: "compaction_trigger" };
  await call({
    onPayload(payload) {
      const { max_output_tokens, ...body } = payload as WireObject;
      assert.ok(max_output_tokens > 0);
      return { ...body, input: [...body.input, trigger] };
    },
  });
  assert.ok(!("max_output_tokens" in g.frames[1]));
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.deepEqual(g.frames[1].input, [trigger]);
});

for (const terminal of ["empty", "inconsistent"])
  test(`out-of-order output_item.done events take precedence over ${terminal} terminal output`, async (t) => {
    const { g, call, messages } = await setup(t);
    const items = ["first", "second"].map((text, i) => ({
      ...events(i + 1).at(-1)!.response!.output[0],
      content: [{ type: "output_text", text, annotations: [] }],
    }));
    g.onFrame = (ws) => {
      if (g.frames.length !== 1) return false;
      const send = (event: unknown) => ws.send(JSON.stringify(event));
      items.forEach((item, output_index) =>
        send({
          type: "response.output_item.added",
          output_index,
          item: { ...item, status: "in_progress", content: [] },
        }),
      );
      for (const output_index of [1, 0])
        send({
          type: "response.output_item.done",
          output_index,
          item: items[output_index],
        });
      send({
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          output: terminal === "empty" ? [] : [items[1]],
        },
      });
      return true;
    };
    const reply = await call();
    assert.deepEqual(
      reply.content.map((block) => (block as TextContent).text),
      ["first", "second"],
    );
    messages.push(reply, user("next"));
    await call();
    assert.equal(g.frames[1].previous_response_id, "resp_1");
    assert.equal(g.frames[1].input.length, 1);
  });

test("terminal output still supports continuation when there are no output_item.done events", async (t) => {
  const { g, call, messages } = await setup(t);
  g.onFrame = (ws) => {
    if (g.frames.length !== 1) return false;
    for (const event of events(1))
      if (event.type !== "response.output_item.done") ws.send(JSON.stringify(event));
    return true;
  };
  messages.push(await call(), user("next"));
  await call();
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.frames[1].input.length, 1);
});

test("reasoning id, combined message text, phase and parsed tool arguments match Pi replay", async (t) => {
  const { g, call, messages } = await setup(t);
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    summary: [],
    encrypted_content: "opaque",
  };
  const text = {
    ...events(1).at(-1)!.response!.output[0],
    phase: "commentary",
    content: [
      { type: "output_text", text: "a" },
      { type: "output_text", text: "b" },
    ],
  };
  const tool = {
    ...events(1, true).at(-1)!.response!.output[0],
    arguments: '{ "id": 42 }',
  };
  const output = [reasoning, text, tool];
  g.onFrame = (ws) => {
    if (g.frames.length !== 1) return false;
    output.forEach((item, i) =>
      ws.send(
        JSON.stringify({
          type: "response.output_item.done",
          item,
          output_index: i,
        }),
      ),
    );
    ws.send(
      JSON.stringify({
        type: "response.completed",
        response: { id: "resp_1", status: "completed", output },
      }),
    );
    return true;
  };
  const reply = await call({}, { tools: [lookup] });
  assert.equal(reply.stopReason, "toolUse");
  messages.push(reply, {
    role: "toolResult",
    toolCallId: (reply.content.at(-1) as ToolCall).id,
    toolName: "lookup",
    content: [{ type: "text", text: "done" }],
    isError: false,
    timestamp: 1,
  });
  await call({}, { tools: [lookup] });
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.deepEqual(
    g.frames[1].input.map((i) => i.type),
    ["function_call_output"],
  );
});

for (const change of ["phase", "text", "arguments", "name", "call_id", "unknown"])
  test(`a changed ${change} prevents continuation`, async (t) => {
    const { g, call, messages } = await setup(t);
    const tool = ["arguments", "name", "call_id"].includes(change);
    if (tool) g.toolFrame = 1;
    const reply = await call();
    messages.push(
      reply,
      tool
        ? {
            role: "toolResult",
            toolCallId: (reply.content[0] as ToolCall).id,
            toolName: "lookup",
            content: [{ type: "text", text: "done" }],
            isError: false,
            timestamp: 1,
          }
        : user("next"),
    );
    await call({
      onPayload(body) {
        const replay = (body as WireObject).input[1];
        if (change === "text") replay.content[0].text = "edited";
        else if (change === "unknown") replay.type = "something_else";
        else replay[change] = change === "arguments" ? '{"id":43}' : "changed";
      },
    });
    assert.equal(g.frames[1].previous_response_id, undefined);
    assert.equal(g.frames[1].input.length, 3);
  });

for (const hook of ["onPayload", "onProviderStreamEvent", "onResponse"])
  test(`${hook} failure never replays or poisons the next request`, async (t) => {
    const { g, call, request } = await setup(t);
    if (hook === "onResponse") g.reject = true;
    const result = await request({
      maxRetries: 4,
      [hook]: async () => {
        throw new Error("failed observer");
      },
    });
    assert.match(result.errorMessage!, /failed observer/);
    assert.equal(g.frames.length, hook === "onProviderStreamEvent" ? 1 : 0);
    assert.equal(g.posts.length, hook === "onResponse" ? 1 : 0);
    g.reject = false;
    if (hook !== "onResponse") assert.equal((await call()).responseId, "resp_" + g.frames.length);
  });

test("HTTP retry-after is capped and real response headers reach the observer", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(429, { "retry-after": "10" });
    res.end("try later");
    return true;
  };
  const seen: ProviderResponse[] = [];
  const result = await request({
    maxRetries: 2,
    maxRetryDelayMs: 100,
    onResponse: (r) => {
      seen.push(r);
    },
  });
  assert.match(result.errorMessage!, /10s retry delay/);
  assert.equal(g.posts.length, 1);
  assert.deepEqual(
    seen.map((r) => r.status),
    [429],
  );
  assert.equal(seen[0].headers["retry-after"], "10");
});

test("fallback header timeout has the same SDK error as direct SSE", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  g.onPost = () => true;
  const options: SimpleStreamOptions = { timeoutMs: 100, maxRetries: 0 };
  const direct = await request({ ...options, transport: "sse" });
  const result = await request(options);
  assert.equal(result.stopReason, "error");
  assert.match(direct.errorMessage!, /timed out/i);
  assert.equal(result.errorMessage, direct.errorMessage);
  assert.equal(g.posts.length, 2);
  assert.equal(g.requests.length, 1);
});

test("fallback header timeout ends at headers even for a slow body", async (t) => {
  const { g, call } = await setup(t);
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    setTimeout(
      () =>
        res.end(
          events(99)
            .map((e) => `data: ${JSON.stringify(e)}\n\n`)
            .join(""),
        ),
      200,
    );
    return true;
  };
  assert.equal((await call({ timeoutMs: 100 })).responseId, "resp_99");
});

test("omitted transport keeps the built-in provider and payload", async (t) => {
  const { g, call } = await setup(t);
  await call({ transport: undefined });
  assert.equal(g.requests.length, 0);
  assert.equal(g.posts.length, 1);
  assert.equal(g.posts[0].body.parallel_tool_calls, undefined);
  assert.equal(g.posts[0].body.text, undefined);
});

test("Pi rejecting an unfinished tool call discards the WS continuation", async (t) => {
  const { g, request, call } = await setup(t);
  g.onFrame = (ws) => {
    const all: WireObject[] = events(1, true);
    for (const event of all.filter((e) => e.type !== "response.output_item.done"))
      ws.send(JSON.stringify(event));
    return true;
  };
  const result = await request();
  assert.match(result.errorMessage!, /unfinished tool call/);
  g.onFrame = undefined;
  await call();
  assert.equal(g.requests.length, 2);
  assert.equal(g.frames.length, 2);
  assert.equal(g.frames[1].previous_response_id, undefined);
});

test("HTTP error observer failure stops before Pi's next retry", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(503, { "retry-after": "0" });
    res.end("busy");
    return true;
  };
  const result = await request({
    maxRetries: 3,
    onResponse() {
      throw new Error("observer failed");
    },
  });
  assert.match(result.errorMessage!, /observer failed/);
  assert.equal(g.posts.length, 1);
});

test("a non-limit code wins over matching message text", async (t) => {
  const { g, request } = await setup(t);
  g.onFrame = (ws) => {
    ws.send(
      JSON.stringify({
        type: "error",
        code: "invalid_request_error",
        message: "Responses websocket connection limit reached",
      }),
    );
    return true;
  };
  const result = await request({ maxRetries: 4 });
  assert.equal(result.stopReason, "error");
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});

test("a null authorization override removes the SDK bearer header on WS", async (t) => {
  const { g, call } = await setup(t);
  await call({ headers: { authorization: null } });
  assert.equal(g.requests[0].auth, undefined);
});

test("invalid timeout options fail before connecting", async (t) => {
  const { g, request } = await setup(t);
  for (const options of [{ timeoutMs: -1 }, { websocketConnectTimeoutMs: -1 }]) {
    const result = await request(options);
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage!, /timeout/i);
  }
  assert.equal(g.requests.length, 0);
});

for (const field of ["websocketConnectTimeoutMs", "timeoutMs"])
  for (const ms of [2_147_483_648, 4_294_967_296])
    test(`${field}=${ms} fails before opening a connection`, async (t) => {
      const { g, request } = await setup(t);
      const result = await request({ [field]: ms });
      assert.equal(result.stopReason, "error");
      assert.ok(result.errorMessage);
      assert.ok(result.errorMessage.includes(field), result.errorMessage);
      assert.match(result.errorMessage, /\b2147483647\b/);
      assert.equal(g.requests.length, 0);
      assert.equal(g.posts.length, 0);
      assert.equal(await g.openConnections(), 0);
    });

for (const ms of [0, 2_147_483_647])
  test(`WS accepts handshake and idle timeouts of ${ms} ms`, async (t) => {
    const { g, call } = await setup(t);
    const result = await call({ websocketConnectTimeoutMs: ms, timeoutMs: ms });
    assert.equal(result.responseId, "resp_1");
    assert.equal(g.requests.length, 1);
    assert.equal(g.posts.length, 0);
  });

test("direct SSE ignores an overflowing WS handshake timeout", async (t) => {
  const { g, call } = await setup(t);
  await call({ transport: "sse", websocketConnectTimeoutMs: 4_294_967_296 });
  assert.equal(g.posts.length, 1);
  assert.equal(g.requests.length, 0);
});

for (const directive of [undefined, "false", "true"])
  test(`fallback delegates 429 quota retries to Pi with x-should-retry=${directive}`, async (t) => {
    const { g, request } = await setup(t);
    g.reject = true;
    g.onPost = (res) => {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
        ...(directive ? { "x-should-retry": directive } : {}),
      });
      res.end(
        JSON.stringify({
          error: { code: "insufficient_quota", message: "quota exceeded" },
        }),
      );
      return true;
    };
    async function run(transport: SimpleStreamOptions["transport"]) {
      const seen: [number, string | undefined][] = [];
      const reply = await request({
        transport,
        maxRetries: 2,
        onResponse: (r) => {
          seen.push([r.status, r.headers["x-should-retry"]]);
        },
      });
      return { seen, message: reply.errorMessage };
    }
    const direct = await run("sse");
    assert.equal(direct.seen.length, directive === "false" ? 1 : 3);
    assert.match(direct.message!, /quota exceeded/);
    assert.deepEqual(await run("websocket-cached"), direct);
    assert.equal(g.posts.length, direct.seen.length * 2);
  });

test("turn-scoped HTTP fallback uses the caller's complete payload and real headers", async (t) => {
  const { g, call, messages, lifecycle } = await setup(t);
  const seen: ProviderResponse[] = [];
  const options: SimpleStreamOptions = {
    onPayload: (body) => ({ ...(body as WireObject), metadata: { kind: "hook" } }),
    onResponse: (r) => {
      seen.push(r);
    },
  };
  lifecycle("agent_start");
  g.turnState = "gateway";
  messages.push(await call(options), user("next"));
  g.onFrame = (ws) => {
    ws.close(1011);
    return true;
  };
  g.reject = true;
  await call({ ...options, maxRetries: 1 });
  assert.equal(g.frames.at(-1)!.previous_response_id, "resp_1");
  assert.equal(g.posts[0].turnState, "gateway");
  assert.equal(g.posts[0].body.previous_response_id, undefined);
  assert.equal(g.posts[0].body.input.length, 3);
  assert.equal(g.posts[0].body.metadata.kind, "hook");
  assert.deepEqual(
    seen.map((r) => r.status),
    [101, 200],
  );
  assert.equal(seen[1].headers["x-should-retry"], undefined);
});

test("mentioning response.done in ordinary HTTP output never changes the terminal event", async (t) => {
  const { g, call } = await setup(t);
  const all: WireObject[] = events(1);
  const text = "response.done 测试";
  all[3].delta = text;
  all[4].item.content[0].text = text;
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(": response.done\n\n" + all.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""));
    return true;
  };
  const seen: string[] = [];
  const result = await call({
    onProviderStreamEvent: (e) => {
      seen.push((e as { type: string }).type);
    },
  });
  assert.equal((result.content[0] as TextContent).text, text);
  assert.deepEqual(
    seen,
    all.map((e) => e.type),
  );
});
