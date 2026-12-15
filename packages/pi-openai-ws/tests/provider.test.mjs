import test from "node:test";
import assert from "node:assert/strict";
import { setup, user } from "./setup.mjs";
import { events } from "./server.mjs";

const marker = Symbol.for("@criogaid/pi-codex-reasoning-effort/rewritten");
const lookup = {
  name: "lookup",
  description: "lookup by id",
  parameters: { type: "object", properties: { id: { type: "integer" } } },
};

for (const off of [undefined, "disabled", null])
  test(`off mapped to ${off} keeps the initial effort and marks only rewritten requests`, async (t) => {
    const { g, model, messages, call } = await setup(t);
    model.reasoning = true;
    model.compat = { supportsMidConvoEffort: true };
    model.thinkingLevelMap = { off, minimal: null };
    const native = off === null ? undefined : (off ?? "none");
    const markers = [];
    const options = {
      onPayload: (body, target) => {
        assert.deepEqual(target.thinkingLevelMap, model.thinkingLevelMap);
        markers.push({ ...body }[marker]);
      },
    };
    const first = await call(options);
    assert.equal(first.providerThinkingLevel, native);
    assert.equal(g.frames[0].reasoning?.effort, native);
    messages.push(first, user("second"));
    const second = await call({ ...options, reasoning: "high" });
    assert.equal(second.providerThinkingLevel, "high");
    messages.push(second, user("same"));
    const third = await call({ ...options, reasoning: "high" });
    messages.push(third, user("off"));
    const last = await call(options);
    assert.equal(last.providerThinkingLevel, native);
    assert.deepEqual(markers, [
      native ? true : undefined,
      true,
      true,
      native ? true : undefined,
    ]);
    assert.equal(g.frames[1].reasoning.effort, native ?? "high");
    assert.equal(g.frames[2].previous_response_id, "resp_2");
    assert.equal(g.frames[2].input.length, 1);
    if (native) {
      assert.equal(g.frames[1].previous_response_id, "resp_1");
      assert.equal(g.frames[1].input.at(-1).reasoning.effort, "high");
      assert.equal(g.frames[3].previous_response_id, "resp_3");
      assert.equal(g.frames[3].input.at(-1).reasoning.effort, native);
      assert.equal(g.frames[3].reasoning.effort, native);
      await call({ ...options, transport: "websocket", reasoning: "low" });
      assert.deepEqual(
        g.frames[4].input.map((i) => i.reasoning?.effort ?? i.role),
        [
          "user",
          "assistant",
          "user",
          "high",
          "assistant",
          "user",
          "assistant",
          "user",
          "low",
        ],
      );
    } else assert.equal(g.frames[3].reasoning, undefined);
  });

for (const mode of [
  "top",
  "additional_tools",
  "tool_search_output",
  "no strict",
])
  test(`gateway body defaults and tool strictness in ${mode} precede the caller hook`, async (t) => {
    const { model, call, g, messages } = await setup(t);
    model.reasoning = true;
    model.compat = {
      supportsMidConvoSystemMessages: true,
      supportsAdditionalTools: mode === "additional_tools",
      supportsToolSearch: mode === "tool_search_output",
      supportsExplicitPromptCacheMode: mode !== "top",
      ...(mode === "no strict" ? { supportsStrictMode: false } : {}),
    };
    const strict = {
      ...lookup,
      name: "strict",
      constrainedSampling: { type: "json_schema", strict: "require" },
    };
    const tools = mode === "no strict" ? [lookup] : [lookup, strict];
    const inline = mode === "tool_search_output";
    if (inline)
      messages.push(
        { role: "system", content: "added", toolsAdded: tools, timestamp: 1 },
        user("continue"),
      );
    await call(
      {
        cacheRetention: "long",
        maxTokens: 8,
        temperature: 0.4,
        onPayload(body) {
          assert.deepEqual(body.text, { verbosity: "low" });
          assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
          assert.equal(body.tool_choice, "auto");
          assert.equal(body.parallel_tool_calls, true);
          assert.equal(body.store, false);
          assert.equal(body.max_output_tokens, 16);
          assert.equal(body.temperature, 0.4);
          assert.equal(
            body.prompt_cache_key,
            Array.from(t.name).slice(0, 64).join(""),
          );
          assert.ok(!("prompt_cache_retention" in body));
          assert.ok(!("prompt_cache_options" in body));
          assert.equal(body[marker], undefined);
          assert.deepEqual(body.reasoning, { effort: "none", summary: "auto" });
          const declared =
            body.tools ?? body.input.find((item) => item.type === mode).tools;
          assert.equal(
            declared[0].strict,
            mode === "no strict" ? undefined : null,
          );
          if (declared[1]) assert.equal(declared[1].strict, true);
          return {
            ...body,
            tool_choice: "required",
            text: { verbosity: "medium" },
            metadata: { custom: "yes" },
          };
        },
      },
      { systemPrompt: "act", tools: inline ? [] : tools },
    );
    assert.equal(g.frames[0].tool_choice, "required");
    assert.equal(g.frames[0].text.verbosity, "medium");
    assert.equal(g.frames[0].metadata.custom, "yes");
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
  const headers = g.headers;
  assert.equal(headers["user-agent"], "pi-test");
  assert.equal(headers["openai-beta"], "responses_websockets=2026-02-06");
  assert.equal(headers.originator, "pi");
  assert.equal(headers["session-id"], t.name.slice(0, 64));
  assert.equal(headers["x-client-request-id"], headers["session-id"]);
  assert.equal(headers.authorization, "Bearer sk-test");
  assert.equal(headers["x-model"], "custom");
  assert.ok(!Object.keys(headers).some((k) => k.startsWith("x-stainless-")));
  for (const key of [
    "x-remove",
    "x-codex-turn-state",
    "content-type",
    "accept",
  ])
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
    const all = events(1);
    all.at(-1).type = "response.done";
    all.at(-1).response.end_turn = fallback;
    const seen = [];
    g.reject = fallback;
    g.onPost = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const data = all
        .map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`)
        .join("");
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
  assert.ok(
    next.max_output_tokens > 0 &&
      next.max_output_tokens < first.max_output_tokens,
  );
  assert.equal(next.previous_response_id, "resp_1");
  assert.equal(next.input.length, 1);
});

test("a compaction trigger without max_output_tokens continues the previous response", async (t) => {
  const { g, call, messages } = await setup(t);
  messages.push(await call());
  const trigger = { type: "compaction_trigger" };
  await call({
    onPayload({ max_output_tokens, ...body }) {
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
      ...events(i + 1).at(-1).response.output[0],
      content: [{ type: "output_text", text, annotations: [] }],
    }));
    g.onFrame = (ws) => {
      if (g.frames.length !== 1) return false;
      const send = (event) => ws.send(JSON.stringify(event));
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
      reply.content.map((block) => block.text),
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
      if (event.type !== "response.output_item.done")
        ws.send(JSON.stringify(event));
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
    ...events(1).at(-1).response.output[0],
    phase: "commentary",
    content: [
      { type: "output_text", text: "a" },
      { type: "output_text", text: "b" },
    ],
  };
  const tool = {
    ...events(1, true).at(-1).response.output[0],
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
    toolCallId: reply.content.at(-1).id,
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

for (const change of [
  "phase",
  "text",
  "arguments",
  "name",
  "call_id",
  "unknown",
])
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
            toolCallId: reply.content[0].id,
            toolName: "lookup",
            content: [{ type: "text", text: "done" }],
            isError: false,
            timestamp: 1,
          }
        : user("next"),
    );
    await call({
      onPayload(body) {
        const replay = body.input[1];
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
    assert.match(result.errorMessage, /failed observer/);
    assert.equal(g.frames.length, hook === "onProviderStreamEvent" ? 1 : 0);
    assert.equal(g.posts.length, hook === "onResponse" ? 1 : 0);
    g.reject = false;
    if (hook !== "onResponse")
      assert.equal((await call()).responseId, "resp_" + g.frames.length);
  });

test("HTTP retry-after is capped and real response headers reach the observer", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(429, { "retry-after": "10" });
    res.end("try later");
    return true;
  };
  const seen = [];
  const result = await request({
    maxRetries: 2,
    maxRetryDelayMs: 100,
    onResponse: (r) => {
      seen.push(r);
    },
  });
  assert.match(result.errorMessage, /10s retry delay/);
  assert.equal(g.posts.length, 1);
  assert.deepEqual(
    seen.map((r) => r.status),
    [429],
  );
  assert.equal(seen[0].headers["retry-after"], "10");
});

test("fallback header timeout aborts the HTTP request without retrying WS", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  g.onPost = () => true;
  const result = await request({ timeoutMs: 100, maxRetries: 0 });
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /headers timed out/);
  assert.equal(g.posts.length, 1);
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
    const all = events(1, true);
    for (const event of all.filter(
      (e) => e.type !== "response.output_item.done",
    ))
      ws.send(JSON.stringify(event));
    return true;
  };
  const result = await request();
  assert.match(result.errorMessage, /unfinished tool call/);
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
  assert.match(result.errorMessage, /observer failed/);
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

test("a null authorization override cannot drop the gateway bearer header", async (t) => {
  const { g, call } = await setup(t);
  await call({ headers: { authorization: null } });
  assert.equal(g.requests[0].auth, "Bearer sk-test");
});

test("invalid timeout options fail before connecting", async (t) => {
  const { g, request } = await setup(t);
  for (const options of [
    { timeoutMs: -1 },
    { websocketConnectTimeoutMs: -1 },
  ]) {
    const result = await request(options);
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage, /timeout/i);
  }
  assert.equal(g.requests.length, 0);
});

test("an exhausted quota is terminal even with an HTTP retry budget", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": "0",
    });
    res.end(
      JSON.stringify({
        error: { code: "insufficient_quota", message: "quota exceeded" },
      }),
    );
    return true;
  };
  const reply = await request({ maxRetries: 2 });
  assert.match(reply.errorMessage, /quota exceeded/);
  assert.equal(g.posts.length, 1);
});

test("turn-scoped HTTP fallback uses the caller's complete payload and real headers", async (t) => {
  const { g, call, messages, lifecycle } = await setup(t);
  const seen = [];
  const options = {
    onPayload: (body) => ({ ...body, metadata: { kind: "hook" } }),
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
  assert.equal(g.frames.at(-1).previous_response_id, "resp_1");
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
  const all = events(1);
  const text = "response.done 测试";
  all[3].delta = text;
  all[4].item.content[0].text = text;
  g.reject = true;
  g.onPost = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      ": response.done\n\n" +
        all.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
    );
    return true;
  };
  const seen = [];
  const result = await call({
    onProviderStreamEvent: (e) => {
      seen.push(e.type);
    },
  });
  assert.equal(result.content[0].text, text);
  assert.deepEqual(
    seen,
    all.map((e) => e.type),
  );
});
