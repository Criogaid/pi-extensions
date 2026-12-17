import test from "node:test";
import assert from "node:assert/strict";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { events, connectionLimit } from "./server.mjs";
import { setup } from "./setup.mjs";

const denied = { code: "unsupported", message: "request denied" };

for (const [name, failure, retryable = false] of [
  [
    "response.failed",
    { type: "response.failed", response: { status: "failed", error: denied } },
  ],
  [
    "failure details",
    {
      type: "response.failed",
      response: {
        status: "failed",
        incomplete_details: { reason: "content_filter" },
      },
    },
  ],
  ["flat error", { type: "error", ...denied }],
  ["nested error", { type: "error", error: denied }],
  ["nested code only", { type: "error", error: { code: "unsupported" } }],
  [
    "nested non-string message",
    { type: "error", error: { message: { detail: "unavailable" } } },
  ],
  ["flat limit", { type: "error", message: connectionLimit.message }, true],
  ["nested limit", { type: "error", error: connectionLimit }, true],
  [
    "failed limit",
    {
      type: "response.failed",
      response: {
        status: "failed",
        error: { message: connectionLimit.message },
      },
    },
    true,
  ],
])
  test(`WS delegates ${name} formatting to Pi and observes the original frame once`, async (t) => {
    const { g, request } = await setup(t);
    const frames = [...events(1).slice(0, 4), failure];
    g.onFrame = (ws) => {
      for (const event of frames) ws.send(JSON.stringify(event));
      return true;
    };
    g.onPost = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        frames.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
      );
      return true;
    };
    const direct = await request({ transport: "sse" });
    const seen = [];
    const ws = await request({
      maxRetries: 2,
      onProviderStreamEvent: async (e) => {
        await Promise.resolve();
        seen.push(e);
      },
    });
    assert.equal(direct.stopReason, "error");
    assert.equal(ws.stopReason, "error");
    assert.equal(ws.errorMessage, direct.errorMessage);
    assert.equal(ws.rawStopReason, direct.rawStopReason);
    assert.deepEqual(ws.content, direct.content);
    assert.deepEqual(seen, frames);
    assert.equal(isRetryableAssistantError(ws), retryable);
    assert.equal(g.frames.length, 1);
    assert.equal(g.posts.length, 1);
  });

test("a nested error before output preserves observer failure without a retry", async (t) => {
  const { g, request } = await setup(t);
  const failure = { type: "error", error: denied };
  g.onFrame = (ws) => {
    ws.send(JSON.stringify(failure));
    return true;
  };
  const seen = [];
  const reply = await request({
    maxRetries: 3,
    onProviderStreamEvent: async (e) => {
      seen.push(e);
      throw new Error("failed observer");
    },
  });
  assert.deepEqual(seen, [failure]);
  assert.match(reply.errorMessage, /failed observer/);
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});

for (const timeoutMs of [-1, 125.5, NaN])
  test(`invalid timeout ${timeoutMs} is rejected by the same SDK rule as SSE`, async (t) => {
    const { g, request } = await setup(t);
    let payloads = 0;
    const opts = {
      timeoutMs,
      onPayload: () => {
        payloads++;
      },
    };
    const direct = await request({ ...opts, transport: "sse" });
    const ws = await request(opts);
    assert.equal(direct.stopReason, "error");
    assert.equal(ws.errorMessage, direct.errorMessage);
    assert.equal(payloads, 2);
    assert.equal(g.requests.length, 0);
    assert.equal(g.posts.length, 0);
  });

for (const maxRetries of [undefined, 0, 1])
  test(`fallback preserves SDK network errors at maxRetries=${maxRetries}`, async (t) => {
    const { g, request } = await setup(t);
    g.reject = true;
    let posts = 0;
    const opts = {
      maxRetries,
      fetch: async () => {
        posts++;
        throw new Error("fetch failed", { cause: new Error("no route") });
      },
    };
    const direct = await request({ ...opts, transport: "sse" });
    const fallback = await request(opts);
    assert.equal(fallback.errorMessage, direct.errorMessage);
    assert.equal(posts, 2 * (1 + (maxRetries ?? 0)));
    assert.equal(g.requests.length, 1);
  });

test("malformed data mentioning response.done keeps the SDK parse error", async (t) => {
  const { g, request } = await setup(t);
  g.reject = true;
  const options = {
    fetch: async () =>
      new Response("data: invalid response.done text\n\n", {
        headers: { "content-type": "text/event-stream" },
      }),
  };
  const direct = await request({ ...options, transport: "sse" });
  const fallback = await request(options);
  assert.equal(direct.stopReason, "error");
  assert.equal(fallback.errorMessage, direct.errorMessage);
});

test("fallback preserves network error text even after WS used the retry budget", async (t) => {
  const { g, request } = await setup(t);
  g.onFrame = (ws) => {
    ws.close(1011);
    return true;
  };
  let posts = 0;
  const options = {
    fetch: async () => {
      posts++;
      throw new Error("no route");
    },
  };
  const direct = await request({ ...options, transport: "sse", maxRetries: 0 });
  const fallback = await request({ ...options, maxRetries: 2 });
  assert.equal(posts, 2);
  assert.equal(g.frames.length, 2);
  assert.equal(fallback.errorMessage, direct.errorMessage);
});

test("two WS sends and an HTTP retry produce one public stream and one payload", async (t) => {
  const { g, stream } = await setup(t);
  g.onFrame = (ws) => {
    ws.close(1011);
    return true;
  };
  g.onPost = (res) => {
    if (g.posts.length > 1) return false;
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
  const controller = new AbortController();
  const statuses = [];
  let calls = 0;
  let preparedAt;
  const source = stream({
    signal: controller.signal,
    maxRetries: 3,
    onPayload: (body) => {
      preparedAt = Date.now();
      return { ...body, metadata: { call: String(++calls) } };
    },
    onResponse: (response) => {
      statuses.push(response.status);
    },
  });
  const emitted = [];
  for await (const event of source) {
    emitted.push(event.type);
    if (event.type === "start")
      assert.ok(event.partial.timestamp <= preparedAt);
  }
  assert.deepEqual(emitted, [
    "start",
    "text_start",
    "text_delta",
    "text_end",
    "done",
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(statuses, [101, 101, 429, 200]);
  assert.equal(controller.signal.aborted, false);
  assert.equal(g.frames.length, 2);
  assert.equal(g.posts.length, 2);
  assert.deepEqual(g.posts[0].body, g.posts[1].body);
  assert.equal(g.posts[1].body.metadata.call, "1");
  const reply = await source.result();
  assert.equal(reply.diagnostics.length, 2);
  assert.ok(reply.timestamp <= preparedAt);
  assert.ok(reply.durationMs >= 0);
});

test("a caller can still abort HTTP fallback without a retry", async (t) => {
  const { g, request } = await setup(t);
  const controller = new AbortController();
  g.reject = true;
  g.onPost = () => {
    controller.abort();
    return true;
  };
  const reply = await request({ signal: controller.signal, maxRetries: 3 });
  assert.equal(reply.stopReason, "aborted");
  assert.equal(g.requests.length, 1);
  assert.equal(g.posts.length, 1);
});
