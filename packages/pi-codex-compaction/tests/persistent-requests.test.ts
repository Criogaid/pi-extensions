import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { COMPACTION_SETTINGS_RELATIVE_PATH } from "../src/fallback-settings.js";
import codexCompaction from "../src/index.js";
import { isObject, isObjectArray, type JsonObject } from "../src/protocol.js";
import {
  astraModel,
  isolateAgentConfig,
  isCompactionRequest,
  publicAstraModel,
  sessionFixture,
  sseResponse,
  textEvents,
} from "./helpers.js";

const settings = join(isolateAgentConfig(), COMPACTION_SETTINGS_RELATIVE_PATH);
mkdirSync(dirname(settings), { recursive: true });
writeFileSync(settings, JSON.stringify({ version: 2, reasoningEffortUpdates: { enabled: true } }));

const start = Date.UTC(2026, 11, 10, 12);
const minute = 60_000;
const deadline = {
  type: "reasoning_deadline",
  id: "rd_1",
  deadline: new Date(start + 62 * minute).toISOString(),
  reason: "activated",
};
const reminder = {
  type: "current_time_reminder",
  id: "ctr_1",
  current_time: new Date(start).toISOString(),
};
const clock = { type: "clock_call", id: "cc_1", call_id: "call_clock" };
const time = {
  type: "clock_call_output",
  id: "cco_1",
  call_id: clock.call_id,
  output: reminder.current_time,
};
const reasoning = {
  type: "reasoning",
  id: "rs_1",
  encrypted_content: "opaque-thinking",
  summary: [],
};
const call = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_ping",
  name: "ping",
  arguments: "{  }",
  status: "completed",
};

function callResponse(usage = 500, status: "completed" | "incomplete" = "completed") {
  const output = [deadline, reasoning, reminder, clock, time, call];
  return sseResponse([
    { type: "response.created", response: { id: "resp_ping" } },
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item },
      { type: "response.output_item.done", output_index, item },
    ]),
    {
      type: `response.${status}`,
      response: {
        id: "resp_ping",
        status,
        output,
        incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : undefined,
        usage: { input_tokens: usage, output_tokens: 20, total_tokens: usage + 20 },
      },
    },
  ]);
}

const ping: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "ping",
    label: "ping",
    description: "Reply with pong",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
  });
  pi.on("session_start", () => {
    pi.setActiveTools(["ping"]);
  });
};

function persistentInput(payload: JsonObject) {
  assert.ok(isObjectArray(payload.input) && isObjectArray(payload.tools));
  assert.equal(payload.tools.filter((tool) => tool.type === "clock").length, 1);
  assert.deepEqual(payload.reasoning, {
    summary: "auto",
    experimental: { persistent: { deadline: "24h" } },
  });
  assert.equal(payload.store, false);
  assert.deepEqual(payload.include, ["reasoning.encrypted_content"]);
  assert.ok(payload.input.every((item) => item.type !== "configuration_update"));
  return payload.input;
}

function assertTiming(input: JsonObject[]) {
  const first = input.findIndex((item) => item.id === deadline.id);
  assert.ok(first >= 0);
  assert.deepEqual(input.slice(first, first + 6), [
    deadline,
    reasoning,
    reminder,
    clock,
    time,
    call,
  ]);
  assert.equal(input[first + 6].type, "function_call_output");
  for (const item of [deadline, reminder, clock, time])
    assert.equal(input.filter((i) => i.id === item.id).length, 1);
}

test("a tool continuation replays the clock in order, counts down and settles without changing Pi effort", async (t) => {
  const statuses: (string | undefined)[] = [];
  let attempts = 0;
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [publicAstraModel(base)],
    respond() {
      if (++attempts === 1) return callResponse();
      if (attempts === 2) t.mock.timers.tick(minute);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...fixture.session.extensionRunner.getUIContext(),
      setStatus(key, value) {
        if (key === "codex-persistent") statuses.push(value);
      },
    },
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Use the ping tool.");
  assert.deepEqual(fixture.errors, []);
  assert.equal(fixture.requests.length, 2);
  persistentInput(fixture.requests[0].payload);
  assertTiming(persistentInput(fixture.requests[1].payload));
  assert.ok(statuses.includes("Persistent · 1h 2m remaining"));
  assert.ok(statuses.includes("Persistent · 1h 1m remaining"));
  assert.equal(statuses.at(-1), "Persistent");
  await fixture.session.prompt("/persistent");
  t.mock.timers.tick(62 * minute);
  assert.equal(statuses.at(-1), undefined);
  await fixture.session.prompt("Continue normally.");
  const normal = fixture.requests.at(-1)?.payload;
  assert.ok(normal && isObjectArray(normal.input));
  assert.deepEqual(normal.reasoning, { effort: "low", summary: "auto" });
  assert.ok(!normal.input.some((item) => item.type === deadline.type));
});

test("aborting a task clears its timer and does not replay the abandoned response", async (t) => {
  const statuses: (string | undefined)[] = [];
  const fixture = await sessionFixture({
    extensions: [
      codexCompaction,
      (pi) => {
        pi.on("provider_stream_event", ({ data }, ctx) => {
          if (
            isObject(data) &&
            data.type === "response.output_item.done" &&
            isObject(data.item) &&
            data.item.id === deadline.id
          ) {
            ctx.abort();
          }
        });
      },
    ],
    models: (base) => [publicAstraModel(base)],
    respond: () => (fixture.requests.length === 1 ? callResponse() : undefined),
  });
  t.after(() => fixture.close());
  await fixture.session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...fixture.session.extensionRunner.getUIContext(),
      setStatus(key, value) {
        if (key === "codex-persistent") statuses.push(value);
      },
    },
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Cancel this task.");
  assert.ok(statuses.includes("Persistent · 1h 2m remaining"));
  t.mock.timers.tick(62 * minute);
  assert.equal(statuses.at(-1), "Persistent");
  await fixture.session.prompt("Start a different task.");
  assert.equal(fixture.requests.length, 2);
  assert.ok(
    !persistentInput(fixture.requests[1].payload).some((item) => item.type === deadline.type),
  );
  assert.deepEqual(fixture.errors, []);
});

test("mid-turn V2 keeps the timing items on retry and continues from the opaque checkpoint exactly once", async (t) => {
  let ordinary = 0;
  let attempts = 0;
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [publicAstraModel(base)],
    settings: {
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 128 },
      retry: { enabled: false, provider: { maxRetries: 1 } },
    },
    respond(request) {
      if (!isCompactionRequest(request)) return ++ordinary === 3 ? callResponse(31_500) : undefined;
      if (++attempts === 1)
        return Response.json(
          { error: { code: "server_error" } },
          { status: 503, headers: { "retry-after-ms": "1" } },
        );
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("First turn. ".repeat(100));
  await fixture.session.prompt("Second turn. ".repeat(100));
  await fixture.session.prompt("Use the ping tool and keep working.");
  assert.deepEqual(fixture.errors, []);
  assert.deepEqual(fixture.requests.map(isCompactionRequest), [
    false,
    false,
    false,
    true,
    true,
    false,
  ]);
  const [, , , v2, retry, next] = fixture.requests;
  const input = persistentInput(v2.payload);
  assertTiming(input);
  assert.equal(input.at(-1)?.type, "compaction_trigger");
  assert.deepEqual(retry.payload, v2.payload);
  const continued = persistentInput(next.payload);
  assert.equal(continued.filter((item) => item.type === "compaction").length, 1);
  assert.ok(!continued.some((item) => item.type === deadline.type || item.type === call.type));
});

test("an earlier hook's clock, other tools and unrelated reasoning fields survive the mode switch", async (t) => {
  const extra = { type: "function", name: "fixture", parameters: { type: "object" } };
  const update = { type: "configuration_update", reasoning: { effort: "high", summary: "auto" } };
  const fixture = await sessionFixture({
    extensions: [
      (pi) => {
        pi.on("before_provider_request", ({ payload }) => {
          assert.ok(isObject(payload) && isObjectArray(payload.input));
          return {
            ...payload,
            input: [...payload.input, update],
            tools: [extra, { type: "clock" }],
            include: ["web_search_call.action.sources"],
            reasoning: { effort: "high", summary: "auto" },
          };
        });
      },
      codexCompaction,
    ],
    models: (base) => [publicAstraModel(base)],
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Use the existing tools.");
  const { payload } = fixture.requests[0];
  assert.deepEqual(payload.tools, [extra, { type: "clock" }]);
  assert.deepEqual(payload.include, [
    "web_search_call.action.sources",
    "reasoning.encrypted_content",
  ]);
  assert.ok(isObjectArray(payload.input));
  assert.deepEqual(payload.input.at(-1), {
    type: "configuration_update",
    reasoning: { summary: "auto" },
  });
  assert.deepEqual(fixture.errors, []);
});

test("a truncated tool call replays the original deadline before Pi's failed tool result", async (t) => {
  let attempts = 0;
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [publicAstraModel(base)],
    respond: () => (++attempts === 1 ? callResponse(500, "incomplete") : undefined),
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Use the ping tool.");
  assert.equal(fixture.requests.length, 2);
  assertTiming(persistentInput(fixture.requests[1].payload));
  assert.deepEqual(fixture.errors, []);
});

test("a persistent sample cannot start a second task through Pi's streaming cache warmer", async (t) => {
  let attempted = false;
  const fixture = await sessionFixture({
    extensions: [
      (pi) => {
        pi.on("cache_warming_decision", () => {
          attempted = true;
          return { action: "warm" };
        });
      },
      codexCompaction,
    ],
    models: (base) => [
      {
        ...astraModel(base),
        promptCache: { short: 30, long: 30 },
        cost: { input: 10, output: 10, cacheRead: 1, cacheWrite: 0 },
      },
    ],
    settings: { cacheWarming: "streaming" },
    async respond() {
      if (fixture.requests.length !== 2) return;
      const next = fixture.session.cacheWarmingStatus?.nextWarmAt;
      assert.ok(next);
      t.mock.timers.tick(next - Date.now());
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("Establish the context usage. ".repeat(80));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Keep working. ".repeat(160));
  assert.ok(attempted);
  assert.equal(fixture.requests.length, 2);
  assert.deepEqual(fixture.errors, []);
});

test("a text fallback dropping the active deadline cannot silently grant another day", async (t) => {
  const notices: string[] = [];
  let requests = 0;
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [publicAstraModel(base)],
    settings: { compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 } },
    respond(request) {
      if (isCompactionRequest(request))
        return Response.json({ error: { message: "No V2 support" } }, { status: 400 });
      requests++;
      if (requests === 3) return callResponse();
      if (requests !== 4) return;
      const next = { ...call, id: "fc_next", call_id: "call_next" };
      return sseResponse([
        { type: "response.created", response: { id: "resp_next" } },
        { type: "response.output_item.done", output_index: 0, item: next },
        {
          type: "response.completed",
          response: {
            id: "resp_next",
            status: "completed",
            output: [next],
            usage: { input_tokens: 31_500, output_tokens: 20, total_tokens: 31_520 },
          },
        },
      ]);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...fixture.session.extensionRunner.getUIContext(),
      notify(message, level) {
        if (level === "warning") notices.push(message);
      },
    },
  });
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Build up earlier history. ".repeat(80));
  await fixture.session.prompt("Preserve prior constraints. ".repeat(80));
  await fixture.session.prompt("Use two tools.");
  assert.ok(fixture.requests.some(isCompactionRequest));
  const continuation = fixture.requests.at(-1)?.payload;
  assert.ok(continuation && isObjectArray(continuation.input));
  assert.ok(continuation.input.some((item) => item.call_id === "call_next"));
  assert.ok(!continuation.input.some((item) => item.call_id === call.call_id));
  assert.ok(isObject(continuation.reasoning));
  assert.equal(continuation.reasoning.experimental, undefined);
  assert.ok(notices.some((notice) => notice.includes("deadline")));
  assert.deepEqual(fixture.errors, []);
});

test("a Codex gateway gets disabled effort and a local clock through tools, V2 retry and restoration", async (t) => {
  let ordinary = 0;
  let attempts = 0;
  const statuses: (string | undefined)[] = [];
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [astraModel(base)],
    settings: {
      transport: "websocket-cached",
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 128 },
      retry: { enabled: false, provider: { maxRetries: 1 } },
    },
    respond(request) {
      if (isCompactionRequest(request)) {
        if (++attempts === 1)
          return new Response("Busy", { status: 503, headers: { "retry-after-ms": "1" } });
        t.mock.timers.tick(5 * minute);
        return;
      }
      if (++ordinary !== 3) return;
      if (
        isObjectArray(request.payload.tools) &&
        request.payload.tools.some((tool) => tool.type === "clock")
      ) {
        return sseResponse([
          { type: "error", code: "invalid_request_error", message: "Unsupported tool type: clock" },
        ]);
      }
      const item = { ...call, name: "curr_time", namespace: "clock", arguments: "{}" };
      return sseResponse([
        { type: "response.created", response: { id: "resp_clock" } },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_clock",
            status: "completed",
            output: [item],
            usage: { input_tokens: 31_500, output_tokens: 20, total_tokens: 31_520 },
          },
        },
      ]);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...fixture.session.extensionRunner.getUIContext(),
      setStatus(key, value) {
        if (key === "codex-persistent") statuses.push(value);
      },
    },
  });
  const tools = fixture.session.getActiveToolNames();
  await fixture.session.prompt("First turn. ".repeat(100));
  await fixture.session.prompt("Second turn. ".repeat(100));
  t.mock.timers.enable({ apis: ["Date"], now: start });
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Check the current time.");
  assert.deepEqual(fixture.requests.map(isCompactionRequest), [
    false,
    false,
    false,
    true,
    true,
    false,
  ]);
  assert.deepEqual(fixture.requests[4].bodyBytes, fixture.requests[3].bodyBytes);
  for (const [index, { payload }] of fixture.requests.slice(2).entries()) {
    assert.ok(isObjectArray(payload.input));
    const updates = payload.input.filter((item) => item.type === "configuration_update");
    const effective = updates.at(-1)?.reasoning ?? payload.reasoning;
    assert.ok(isObject(effective));
    assert.equal(effective.effort, "disabled");
    assert.deepEqual(payload.reasoning, {
      effort: index === 3 ? "disabled" : "low",
      summary: "auto",
    });
    assert.ok(
      !isObjectArray(payload.tools) || !payload.tools.some((tool) => tool.type === "clock"),
    );
    const clocks = payload.input.flatMap((item) =>
      item.type === "additional_tools" && isObjectArray(item.tools)
        ? item.tools.filter((tool) => tool.type === "namespace" && tool.name === "clock")
        : [],
    );
    assert.equal(clocks.length, 1);
    assert.ok(isObjectArray(clocks[0].tools));
    assert.deepEqual(
      clocks[0].tools.map((tool) => tool.name),
      ["curr_time", "sleep"],
    );
    assert.match(JSON.stringify(payload.input), /2026-12-11 12:00:00 UTC/);
    const checkpoint = payload.input.findIndex((item) => item.type === "compaction");
    assert.ok(
      payload.input.findIndex(
        (item) => item.role === "developer" && JSON.stringify(item).includes("task deadline"),
      ) > checkpoint,
    );
  }
  const v2 = fixture.requests[3].payload.input;
  assert.ok(isObjectArray(v2));
  assert.equal(v2.at(-1)?.type, "compaction_trigger");
  const before = fixture.requests[2].payload.input;
  assert.ok(isObjectArray(before));
  assert.deepEqual(v2.slice(0, before.length), before);
  assert.match(
    JSON.stringify(v2.find((item) => item.type === "function_call_output")?.output),
    /2026-12-10 12:00:00 UTC/,
  );
  assert.ok(statuses.includes("Persistent · 24h 0m remaining"));
  assert.equal(statuses.at(-1), "Persistent");
  await fixture.session.prompt("Start a fresh task. ".repeat(100));
  assert.match(JSON.stringify(fixture.requests.at(-1)?.payload.input), /2026-12-11 12:05:00 UTC/);
  await fixture.session.prompt("/persistent");
  assert.deepEqual(fixture.session.getActiveToolNames(), tools);
  await fixture.session.prompt("Continue normally.");
  const restored = fixture.requests.at(-1)?.payload;
  assert.ok(restored && isObject(restored.reasoning));
  assert.equal(restored.reasoning.effort, "disabled");
  assert.ok(isObjectArray(restored.input));
  const restoration = restored.input.at(-1);
  assert.equal(restoration?.type, "configuration_update");
  assert.deepEqual(restoration?.reasoning, { effort: "low" });
  assert.doesNotMatch(JSON.stringify(restored.tools ?? []), /curr_time/);
  assert.match(
    JSON.stringify(restored.input),
    /previous reasoning budget and deadline no longer apply/i,
  );

  // The next V2 window has no explicit disabled update. Only its request baseline carries it.
  attempts = 0;
  const count = fixture.requests.length;
  await fixture.session.compact();
  const second = fixture.requests.slice(count);
  assert.equal(second.length, 2);
  assert.deepEqual(second[0].bodyBytes, second[1].bodyBytes);
  const compacted = second[0].payload;
  assert.deepEqual(compacted.reasoning, restored.reasoning);
  assert.ok(isObjectArray(compacted.input));
  assert.deepEqual(compacted.input.slice(0, restored.input.length), restored.input);
  assert.deepEqual(
    compacted.input.filter((item) => item.type === "configuration_update"),
    [restoration],
  );
  assert.equal(compacted.input.at(-1)?.type, "compaction_trigger");
  assert.deepEqual(fixture.errors, []);
});

for (const [name, baseUrl, override, protocol, transport] of [
  ["official", "https://api.openai.com/v1", undefined, "responses", "websocket-cached"],
  ["gateway", "https://gateway.example/v1", undefined, "codex", "sse"],
  ["public gateway", "https://gateway.example/v1", "responses", "responses", "sse"],
  ["Codex override", "https://api.openai.com/v1", "codex", "codex", "websocket-cached"],
] as const) {
  test(`${name} selects ${protocol} and keeps its clock state across a transport switch`, async (t) => {
    const fixture = await sessionFixture({
      extensions: [codexCompaction],
      settings: { transport },
      models: (base) => {
        const model = astraModel(base);
        const compat = override
          ? { ...model.compat, persistentReasoning: { protocol: override } }
          : model.compat;
        return [{ ...model, baseUrl, compat }];
      },
    });
    t.after(() => fixture.close());
    const { session, requests } = fixture;
    const tools = session.getActiveToolNames();
    const active = protocol === "codex" ? [...tools, "curr_time", "sleep"] : tools;
    await session.prompt("/persistent");
    assert.deepEqual(session.getActiveToolNames(), active);
    await session.prompt("First task.");
    session.settingsManager.setTransport(transport === "sse" ? "websocket-cached" : "sse");
    await session.prompt("Continue on the other transport.");
    assert.equal(requests.length, 2);
    for (const { payload } of requests) {
      if (protocol === "responses") {
        persistentInput(payload);
        assert.doesNotMatch(JSON.stringify(payload), /curr_time/);
      } else {
        assert.deepEqual(payload.reasoning, { effort: "disabled", summary: "auto" });
        assert.match(JSON.stringify(payload.input), /curr_time/);
        assert.doesNotMatch(JSON.stringify(payload.tools ?? []), /clock/);
      }
    }
    const [first, second] = requests.map(({ payload }) => payload.input);
    assert.ok(isObjectArray(first) && isObjectArray(second));
    assert.deepEqual(second.slice(0, first.length), first);
    assert.deepEqual(session.getActiveToolNames(), active);
    await session.prompt("/persistent");
    assert.deepEqual(session.getActiveToolNames(), tools);
    await session.prompt("Back at low effort.");
    session.setThinkingLevel("high");
    await session.prompt("Increase effort.");
    const restored = requests[3].payload;
    assert.ok(isObjectArray(restored.input) && isObject(restored.reasoning));
    if (protocol === "codex") {
      const efforts = restored.input
        .filter((item) => item.type === "configuration_update")
        .map((item) => item.reasoning);
      assert.deepEqual(efforts, [{ effort: "disabled" }, { effort: "low" }, { effort: "high" }]);
    } else {
      assert.equal(restored.reasoning.experimental, undefined);
      assert.doesNotMatch(JSON.stringify(restored.tools ?? []), /clock/);
    }
    assert.deepEqual(fixture.errors, []);
  });
}

test("Codex effort updates keep the full request and reply prefix eligible for WebSocket continuation", async (t) => {
  const replies: JsonObject[] = [];
  const fixture = await sessionFixture({
    extensions: [codexCompaction],
    models: (base) => [astraModel(base)],
    settings: { transport: "websocket-cached" },
    respond() {
      const events = textEvents(replies.length + 1, "Continue.");
      const reply = events.find((event) => event.type === "response.output_item.done")?.item;
      assert.ok(isObject(reply));
      replies.push(reply);
      return sseResponse(events);
    },
  });
  t.after(() => fixture.close());
  const { session, requests } = fixture;
  await session.prompt("First task.");
  await session.prompt("Same effort.");
  session.setThinkingLevel("high");
  await session.prompt("Higher effort.");
  await session.prompt("/persistent");
  await session.prompt("Enable.");
  await session.prompt("Continue.");
  await session.prompt("/persistent");
  await session.prompt("Restore.");
  assert.equal(requests.length, 6);
  const { input: first, ...fields } = requests[0].payload;
  assert.deepEqual(fields.reasoning, { effort: "low", summary: "auto" });
  assert.ok(isObjectArray(first));
  let previous = first;
  for (const [index, { payload }] of requests.slice(1).entries()) {
    const { input, ...nextFields } = payload;
    assert.ok(isObjectArray(input));
    assert.deepEqual(nextFields, fields);
    assert.deepEqual(input.slice(0, previous.length + 1), [...previous, replies[index]]);
    previous = input;
  }
  assert.deepEqual(
    previous.filter((item) => item.type === "configuration_update").map((item) => item.reasoning),
    [{ effort: "low" }, { effort: "high" }, { effort: "disabled" }, { effort: "high" }],
  );
  assert.deepEqual(fixture.errors, []);
});

test("a checkpoint replay failure does not record an unsent Codex persistent sample", async (t) => {
  let duplicateMarker = false;
  const fixture = await sessionFixture({
    extensions: [
      (pi) => {
        pi.on("before_provider_request", ({ payload }) => {
          if (!duplicateMarker || !isObject(payload) || !isObjectArray(payload.input)) return;
          const marker = payload.input.find((item) =>
            JSON.stringify(item).includes("PI_CODEX_REMOTE_CHECKPOINT"),
          );
          if (!marker) return;
          duplicateMarker = false;
          return { ...payload, input: [...payload.input, structuredClone(marker)] };
        });
      },
      codexCompaction,
    ],
    models: (base) => [astraModel(base)],
    settings: { transport: "websocket-cached" },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("Seed history for compaction. ".repeat(80));
  await fixture.session.prompt("Second turn for compaction. ".repeat(80));
  await fixture.session.compact();
  await fixture.session.prompt("/persistent");
  duplicateMarker = true;
  await fixture.session.prompt("Turn whose checkpoint replay throws.");
  const failedTurn = fixture.requests.at(-1)?.payload;
  assert.ok(failedTurn && isObjectArray(failedTurn.input));
  assert.doesNotMatch(JSON.stringify(failedTurn.input), /task deadline/);
  await fixture.session.prompt("Next turn after replay failure.");
  const nextTurn = fixture.requests.at(-1)?.payload;
  assert.ok(nextTurn && isObjectArray(nextTurn.input));
  const deadlineItems = nextTurn.input.filter(
    (item) => item.role === "developer" && JSON.stringify(item).includes("task deadline"),
  );
  assert.equal(deadlineItems.length, 1);
  assert.ok(nextTurn.input.some((item) => item.type === "additional_tools"));
});

test("navigating to an earlier branch drops abandoned Codex persistent history", async (t) => {
  const fixture = await sessionFixture({
    extensions: [codexCompaction],
    models: (base) => [astraModel(base)],
    settings: { transport: "websocket-cached" },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("Base turn before persistent mode.");
  const baseLeaf = fixture.session.sessionManager.getLeafId();
  assert.ok(baseLeaf);
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Turn with persistent enabled.");
  await fixture.session.prompt("/persistent");
  const nav = await fixture.session.navigateTree(baseLeaf, { summarize: false });
  assert.equal(nav.cancelled, false);
  await fixture.session.prompt("Continue on the earlier branch.");
  const payload = fixture.requests.at(-1)?.payload;
  assert.ok(payload && isObjectArray(payload.input));
  assert.doesNotMatch(
    JSON.stringify(payload.input),
    /previous reasoning budget and deadline no longer apply/i,
  );
  assert.deepEqual(fixture.errors, []);
});

test("responses replays timing items from streamed output_item.done even with hosted items and omitted terminal output", async (t) => {
  let attempts = 0;
  const webSearch = { type: "web_search_call", id: "ws_1", status: "completed" };
  const output = [deadline, webSearch, reasoning, reminder, clock, time, call];
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [publicAstraModel(base)],
    respond() {
      if (++attempts !== 1) return;
      return sseResponse([
        { type: "response.created", response: { id: "resp_streamed" } },
        ...output.map((item, output_index) => ({
          type: "response.output_item.done",
          output_index,
          item,
        })),
        {
          type: "response.completed",
          response: {
            id: "resp_streamed",
            status: "completed",
            usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 },
          },
        },
      ]);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Search and ping.");
  assert.equal(fixture.requests.length, 2);
  const continued = persistentInput(fixture.requests[1].payload);
  assertTiming(continued);
  assert.ok(!continued.some((item) => item.type === "web_search_call"));
  assert.deepEqual(fixture.errors, []);
});

test("codex anchors on the first anchored output item when output[0] has no anchor", async (t) => {
  let attempts = 0;
  const hosted = { type: "web_search_call", id: "ws_1", status: "completed" };
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => [astraModel(base)],
    settings: { transport: "websocket-cached" },
    respond() {
      if (++attempts !== 1) return;
      return sseResponse([
        { type: "response.created", response: { id: "resp_hosted" } },
        { type: "response.output_item.done", output_index: 0, item: hosted },
        { type: "response.output_item.done", output_index: 1, item: call },
        {
          type: "response.completed",
          response: {
            id: "resp_hosted",
            status: "completed",
            usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 },
          },
        },
      ]);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Use hosted search and ping.");
  assert.equal(fixture.requests.length, 2);
  const [first, second] = fixture.requests.map(({ payload }) => payload.input);
  assert.ok(isObjectArray(first) && isObjectArray(second));
  assert.deepEqual(second.slice(0, first.length), first);
  const clockTools = second.filter(
    (item) =>
      item.type === "additional_tools" &&
      isObjectArray(item.tools) &&
      item.tools.some((tool) => tool.type === "namespace" && tool.name === "clock"),
  );
  assert.equal(clockTools.length, 1);
  assert.deepEqual(fixture.errors, []);
});

test("V2 compaction without mid-convo system messages does not leak local clock tools into top-level tools", async (t) => {
  const fixture = await sessionFixture({
    extensions: [ping, codexCompaction],
    models: (base) => {
      const model = astraModel(base);
      const compat = { ...model.compat, supportsMidConvoSystemMessages: false };
      return [{ ...model, compat }];
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt(
    "First persistent turn without mid-convo system messages. ".repeat(80),
  );
  await fixture.session.prompt("Second persistent turn. ".repeat(80));
  // Change a non-interface setting to invalidate the providerRequest snapshot so compaction rebuilds tools from activeTools().
  fixture.session.setThinkingLevel("high");
  await fixture.session.compact();
  const v2 = fixture.requests.at(-1)?.payload;
  assert.ok(v2 && isObjectArray(v2.input));
  assert.equal(v2.input.at(-1)?.type, "compaction_trigger");
  assert.ok(
    !isObjectArray(v2.tools) ||
      !v2.tools.some((tool) => tool.name === "curr_time" || tool.name === "sleep"),
  );
  assert.deepEqual(fixture.errors, []);
});
