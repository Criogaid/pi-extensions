import type { WebSocket } from "ws";
import test, { type TestContext } from "node:test";
import { getCacheWarmingRequestOptions, isRetryableAssistantError } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { events, connectionLimit } from "../server.testing.ts";
import { setup, user } from "../setup.testing.ts";

const empty = [
  events(0)[0],
  { type: "response.in_progress" },
  {
    type: "response.metadata",
    text: "routing notice",
    headers: { "x-codex-turn-state": "route" },
  },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "reasoning", id: "rs_0", summary: [] },
  },
  { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "" },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "reasoning", id: "rs_0", summary: [{ text: "" }] },
  },
];
function send(socket: WebSocket, ...items: unknown[]) {
  for (const event of items) socket.send(JSON.stringify(event));
  return true;
}
function clock(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return (seconds: number) => {
    now += seconds * 1000;
  };
}

for (const [name, event] of [
  [
    "code",
    {
      type: "error",
      error: { code: connectionLimit.code, message: "expired" },
    },
  ],
  ["message", { type: "error", message: connectionLimit.message }],
  [
    "failed response",
    {
      type: "response.failed",
      response: { error: { message: connectionLimit.message } },
    },
  ],
])
  test(`limit by ${name} after empty reasoning rebuilds with full input and hides discarded events`, async (t) => {
    const { call, messages, stream, g, stats, lifecycle } = await setup(t);
    lifecycle("agent_start");
    messages.push(await call(), user("next"));
    const seen: unknown[] = [];
    g.onFrame = (socket) => g.frames.length === 2 && send(socket, ...empty, event);
    const source = stream({
      onResponse: (r) => {
        seen.push(r.status);
      },
      onProviderStreamEvent: (e) => {
        seen.push((e as { type: string }).type);
      },
    });
    const emitted = [];
    for await (const e of source) emitted.push(e.type);
    const result = await source.result();
    assert.equal(result.responseId, "resp_3");
    assert.equal(result.diagnostics, undefined);
    assert.deepEqual(seen, [101, ...events(3).map((e) => e.type)]);
    assert.deepEqual(emitted, ["start", "text_start", "text_delta", "text_end", "done"]);
    assert.equal(g.frames[1].previous_response_id, "resp_1");
    assert.equal(g.frames[2].previous_response_id, undefined);
    assert.equal(g.frames[2].input.length, 3);
    assert.equal(g.frames[2].client_metadata["x-codex-turn-state"], "route");
    assert.equal(g.requests.length, 2);
    assert.equal(g.posts.length, 0);
    assert.match(await stats(), /reconnects: 1/);
    assert.match(await stats(), /WS failures: 0/);
  });

test("a limit after text preserves the actual error and next request opens a fresh WS", async (t) => {
  const { g, request, call, stats } = await setup(t);
  const failure = { type: "error", error: connectionLimit };
  const seen: unknown[] = [];
  g.onFrame = (ws) => send(ws, ...events(1).slice(0, 4), failure);
  const result = await request({
    maxRetries: 4,
    onProviderStreamEvent: (e) => {
      seen.push(e);
    },
  });
  assert.equal(result.stopReason, "error");
  assert.equal(result.errorMessage, connectionLimit.message);
  assert.equal(isRetryableAssistantError(result), true);
  assert.equal((result.content[0] as { text: string }).text, "测试成功");
  assert.deepEqual(seen.at(-1), failure);
  assert.equal(g.frames.length, 1);
  assert.match(await stats(), /WS failures: 0/);
  g.onFrame = undefined;
  await call();
  assert.equal(g.requests.length, 2);
  assert.equal(g.posts.length, 0);
});

test("an expired parent behind lifecycle events is resent only once", async (t) => {
  const { g, call, messages, request } = await setup(t);
  messages.push(await call(), user("next"));
  g.onFrame = (socket) =>
    send(socket, ...empty, {
      type: "error",
      code: "previous_response_not_found",
      message: "missing",
    });
  const reply = await request({ maxRetries: 5 });
  assert.match(reply.errorMessage!, /missing/);
  assert.equal(g.frames.length, 3);
  assert.equal(g.frames[1].previous_response_id, "resp_1");
  assert.equal(g.frames[2].previous_response_id, undefined);
  assert.equal(g.posts.length, 0);
});

for (const close of [1006, 1011])
  test(`close ${close} after lifecycle events retries on fresh WS before HTTP`, async (t) => {
    const { g, call, messages, stats } = await setup(t);
    messages.push(await call(), user("next"));
    g.onFrame = (socket) => {
      if (g.frames.length !== 2) return false;
      send(socket, ...empty);
      if (close === 1006) socket.terminate();
      else socket.close(close, "upstream websocket proxy failed");
      return true;
    };
    const seen: unknown[] = [];
    const reply = await call({
      onProviderStreamEvent: (e) => {
        seen.push((e as { type: string }).type);
      },
    });
    assert.deepEqual(
      seen,
      events(3).map((e) => e.type),
    );
    assert.equal(reply.responseId, "resp_3");
    assert.equal(reply.diagnostics![0].type, "provider_transport_failure");
    assert.equal(reply.diagnostics![0].details!.eventsEmitted, false);
    assert.match(reply.diagnostics![0].error!.message, new RegExp(String(close)));
    assert.equal(g.requests.length, 2);
    assert.equal(g.frames[2].input.length, 3);
    assert.equal(g.frames[2].previous_response_id, undefined);
    assert.equal(g.posts.length, 0);
    assert.match(await stats(), /reconnects: 1/);
  });

for (const item of [
  { type: "message", content: [] },
  {
    type: "function_call",
    name: "lookup",
    id: "fc_1",
    call_id: "c1",
    arguments: "",
  },
  {
    type: "custom_tool_call",
    name: "lookup",
    id: "ctc_1",
    call_id: "c1",
    input: "",
  },
  { type: "reasoning", id: "rs_1", summary: [{ text: "thinking" }] },
])
  test(`${item.type} item commits even before its first text delta`, async (t) => {
    const { g, request } = await setup(t);
    g.onFrame = (ws) => {
      send(ws, events(1)[0], {
        type: "response.output_item.added",
        output_index: 0,
        item,
      });
      ws.close(1011, "cut");
      return true;
    };
    const result = await request({ maxRetries: 3 });
    assert.equal(result.stopReason, "error");
    assert.equal(result.diagnostics![0].details!.eventsEmitted, true);
    assert.equal(g.frames.length, 1);
    assert.equal(g.posts.length, 0);
  });

test("nonempty reasoning delta prevents replay even on a missing parent", async (t) => {
  const { g, request } = await setup(t);
  g.onFrame = (ws) =>
    send(
      ws,
      ...empty.slice(0, 4),
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        delta: "visible",
      },
      {
        type: "error",
        code: "previous_response_not_found",
        message: "missing",
      },
    );
  const result = await request();
  assert.equal((result.content[0] as { thinking: string }).thinking, "visible");
  assert.equal(result.stopReason, "error");
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});

test("one network handshake failure reconnects without spending a frame", async (t) => {
  const { g, call } = await setup(t);
  g.onUpgrade = (socket) => {
    if (g.requests.length > 1) return false;
    socket.destroy();
    return true;
  };
  assert.equal((await call({ maxRetries: 0 })).responseId, "resp_1");
  assert.equal(g.requests.length, 2);
  assert.equal(g.posts.length, 0);
});

test("a connect timeout skips the extra handshake and leaves a POST available", async (t) => {
  const { g, call } = await setup(t);
  g.onUpgrade = (socket) => {
    socket.resume();
    t.after(() => socket.destroy());
    return true;
  };
  const result = await call({ maxRetries: 0, websocketConnectTimeoutMs: 80 });
  assert.equal(result.responseId, "resp_99");
  assert.match(result.diagnostics![0].error!.message, /connect timeout/);
  assert.equal(g.requests.length, 1);
  assert.equal(g.posts.length, 1);
});

test("idle timeout reconnects, but ongoing silent events outlive a single timeout", async (t) => {
  const { g, call } = await setup(t);
  g.onFrame = (ws) => {
    if (g.frames.length === 1) return true;
    let i = 0;
    const timer = setInterval(() => {
      if (i++ < 5) send(ws, { type: "response.in_progress" });
      else {
        clearInterval(timer);
        send(ws, ...events(2));
      }
    }, 40);
    t.after(() => clearInterval(timer));
    return true;
  };
  const reply = await call({ timeoutMs: 160 });
  assert.equal(reply.responseId, "resp_2");
  assert.match(reply.diagnostics![0].error!.message, /idle timeout/);
  assert.equal(g.requests.length, 2);
  assert.equal(g.posts.length, 0);
});

for (const status of [400, 404, 405, 426, 501, 1009])
  test(`${status} goes straight to HTTP with the longest pause`, async (t) => {
    const { g, call, stats } = await setup(t);
    const advance = clock(t);
    if (status === 1009)
      g.onFrame = (ws) => {
        ws.close(1009);
        return true;
      };
    else g.reject = status;
    const reply = await call();
    assert.equal(reply.diagnostics![0].details!.fallbackTransport, "sse");
    assert.match(await stats(), /paused.*Retry in 300s/);
    advance(299);
    await call();
    assert.equal(g.requests.length, 1);
    assert.equal(g.posts.length, 2);
    g.reject = false;
    g.onFrame = undefined;
    advance(1);
    await call();
    assert.equal(g.requests.length, 2);
    assert.match(await stats(), /OpenAI WebSocket enabled/);
  });

test("pauses double to five minutes, requests during the pause do not extend it, success resets", async (t) => {
  const { g, call, stats } = await setup(t);
  const advance = clock(t);
  g.reject = true;
  for (const delay of [30, 60, 120, 240, 300, 300]) {
    const count = g.requests.length;
    await call();
    assert.match(await stats(), new RegExp(`paused.*Retry in ${delay}s`));
    advance(delay - 1);
    await call();
    assert.equal(g.requests.length, count + 1);
    assert.match(await stats(), /paused.*Retry in 1s/);
    advance(1);
  }
  g.reject = false;
  await call();
  assert.match(await stats(), /OpenAI WebSocket enabled/);
  g.onFrame = (ws) => {
    ws.close(1011);
    return true;
  };
  const reply = await call();
  assert.equal(reply.diagnostics!.length, 2);
  assert.match(await stats(), /paused.*Retry in 30s/);
});

test("only three consecutive post-commit closes pause WS", async (t) => {
  const { g, request, call, stats } = await setup(t);
  const advance = clock(t);
  g.interrupt = true;
  for (let i = 0; i < 2; i++) assert.equal((await request()).stopReason, "error");
  g.interrupt = false;
  await call();
  g.interrupt = true;
  for (let i = 0; i < 3; i++) assert.equal((await request()).stopReason, "error");
  assert.equal(g.posts.length, 0);
  assert.match(await stats(), /paused.*Retry in 30s/);
  await call();
  assert.equal(g.posts.length, 1);
  advance(30);
  g.interrupt = false;
  await call();
  assert.equal(g.frames.length, 7);
  assert.match(await stats(), /OpenAI WebSocket enabled/);
});

test("three pre-commit interruptions with no budget left pause WS until the next probe", async (t) => {
  const { g, request, call, stats } = await setup(t);
  const advance = clock(t);
  const options = { maxRetries: 0 };
  g.onFrame = (ws) => {
    send(ws, ...empty);
    ws.close(1011, "before output");
    return true;
  };
  for (let i = 0; i < 3; i++) {
    const reply = await request(options);
    assert.equal(reply.stopReason, "error");
    assert.equal(reply.diagnostics![0].details!.eventsEmitted, false);
  }
  assert.equal(g.frames.length, 3);
  assert.equal(g.posts.length, 0);
  assert.match(await stats(), /paused.*Retry in 30s/);
  assert.equal((await call(options)).responseId, "resp_99");
  assert.equal(g.frames.length, 3);
  advance(30);
  g.onFrame = undefined;
  assert.equal((await call(options)).responseId, "resp_4");
  assert.match(await stats(), /OpenAI WebSocket enabled/);
});

test("cooldown belongs to the header and credential pair and expires on session shutdown", async (t) => {
  const { g, call, close, stats } = await setup(t);
  g.reject = true;
  await call();
  g.reject = false;
  await call({ apiKey: "sk-other" });
  await call({ headers: { "ChatGPT-Account-ID": "tenant" } });
  await call();
  assert.equal(g.requests.length, 3);
  assert.equal(g.posts.length, 2);
  close(t.name);
  assert.match(await stats(), /No OpenAI WebSocket statistics/);
  await call();
  assert.equal(g.requests.length, 4);
});

test("cache warmers cannot borrow or replace continuation state or pause the conversation", async (t) => {
  const { g, call, messages, stats } = await setup(t);
  messages.push(await call(), user("next"));
  const before = await stats();
  await call({ disableContinuation: true });
  assert.equal(g.frames[1].previous_response_id, undefined);
  g.reject = true;
  await call({ disableContinuation: true });
  assert.equal(await stats(), before);
  assert.equal(g.posts.length, 1);
  await call();
  assert.equal(g.requests.length, 3);
  assert.equal(g.frames[2].previous_response_id, "resp_1");
  assert.equal(g.frames[2].input.length, 1);
});

test("warmers follow only the matching channel's pause without changing it", async (t) => {
  const { g, call, stats } = await setup(t);
  const advance = clock(t);
  g.reject = true;
  await call();
  g.reject = false;
  advance(10);
  const before = await stats();
  assert.match(before, /paused.*Retry in 20s/);
  const warm = getCacheWarmingRequestOptions({}, t.signal);
  assert.equal((await call(warm)).responseId, "resp_99");
  assert.equal(g.requests.length, 1);
  assert.equal((await call({ ...warm, apiKey: "sk-other" })).responseId, "resp_1");
  assert.equal(await stats(), before);
  assert.equal((await call()).responseId, "resp_99");
  assert.equal(g.posts.length, 3);
  advance(20);
  assert.equal((await call()).responseId, "resp_2");
});

test("abort during an uncommitted attempt discards held events and closes the socket", async (t) => {
  const { g, request } = await setup(t);
  const controller = new AbortController();
  const seen: unknown[] = [];
  g.onFrame = (ws) => {
    send(ws, ...empty);
    setTimeout(() => controller.abort(), 20);
    return true;
  };
  const reply = await request({
    signal: controller.signal,
    maxRetries: 2,
    onProviderStreamEvent: (e) => {
      seen.push(e);
    },
  });
  assert.equal(reply.stopReason, "aborted");
  assert.deepEqual(seen, []);
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});

test("malformed frames are not retried", async (t) => {
  const { g, request } = await setup(t);
  g.onFrame = (ws) => {
    ws.send("{bad JSON");
    return true;
  };
  const reply = await request({ maxRetries: 3 });
  assert.equal(reply.stopReason, "error");
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});

test("a socket rotates at 45 minutes even while its idle lease is renewed", async (t) => {
  const { g, call, messages } = await setup(t);
  const advance = clock(t);
  for (let minute = 0; minute < 45; minute += 4) {
    messages.push(await call(), user("next"));
    advance(Math.min(4, 45 - minute) * 60);
  }
  assert.equal(g.requests.length, 1);
  await call();
  assert.equal(g.requests.length, 2);
  assert.equal(g.frames.at(-1)!.previous_response_id, undefined);
  assert.equal(g.posts.length, 0);
});

test("session shutdown during held reasoning stops the request without re-opening a socket", async (t) => {
  const { g, request, close, stats } = await setup(t);
  g.onFrame = (ws) => {
    send(ws, ...empty);
    setImmediate(() => close(t.name));
    return true;
  };
  const result = await request({ maxRetries: 3 });
  assert.equal(result.stopReason, "aborted");
  assert.equal(g.requests.length, 1);
  assert.equal(g.posts.length, 0);
  assert.match(await stats(), /No OpenAI WebSocket statistics/);
});

test("an in-flight request keeps ownership of the pooled socket", async (t) => {
  const { g, call, messages } = await setup(t);
  let resolveReady: (socket: WebSocket) => void;
  const ready = new Promise<WebSocket>((resolve) => {
    resolveReady = resolve;
  });
  g.onFrame = (ws) => {
    if (g.frames.length !== 1) return false;
    resolveReady(ws);
    return true;
  };
  const pending = call();
  const first = await ready;
  assert.equal((await call()).responseId, "resp_2");
  send(first, ...events(1));
  messages.push(await pending, user("next"));
  await call();
  assert.equal(g.requests.length, 2);
  assert.equal(g.frames[2].previous_response_id, "resp_1");
});

test("two network-level handshake failures leave all POSTs available for Retry-After", async (t) => {
  const { g, call } = await setup(t);
  g.onUpgrade = (socket) => {
    socket.destroy();
    return true;
  };
  g.onPost = (res) => {
    if (g.posts.length > 1) return false;
    res.writeHead(503, { "retry-after": "0" });
    res.end("try later");
    return true;
  };
  const statuses: number[] = [];
  const reply = await call({
    maxRetries: 1,
    onResponse: (r) => {
      statuses.push(r.status);
    },
  });
  assert.equal(reply.responseId, "resp_99");
  assert.deepEqual(statuses, [503, 200]);
  assert.equal(g.requests.length, 2);
  assert.equal(g.frames.length, 0);
  assert.equal(g.posts.length, 2);
});

test("an HTTP network error cannot exceed the shared send budget", async (t) => {
  const { g, request } = await setup(t);
  g.onFrame = (ws) => {
    ws.close(1011);
    return true;
  };
  let posts = 0;
  const result = await request({
    maxRetries: 2,
    fetch: async () => {
      posts++;
      throw new Error("no route");
    },
  });
  assert.match(result.errorMessage!, /no route/);
  assert.equal(g.frames.length, 2);
  assert.equal(posts, 1);
});
