import assert from "node:assert/strict";
import { beforeEach, describe, it, type Mock, mock } from "node:test";
import { Delivery } from "./delivery.ts";
import type { ActiveRun, RunRecord } from "./runner.ts";
import { usage } from "../fixtures.testing.ts";

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    session: "session-1",
    name: "worker",
    task: "Inspect the code",
    status: "done",
    items: [],
    output: "",
    usage: { ...usage(), turns: 1, contextTokens: 100 },
    ...overrides,
  };
}

function active(overrides: Partial<ActiveRun["run"]> = {}): ActiveRun {
  return {
    run: {
      ...run({ status: "running", ...overrides }),
      cwd: "/workspace",
      tools: ["read"],
    },
    controller: new AbortController(),
    steering: [],
    tools: new Map(),
  };
}

describe("Delivery", () => {
  let send: Mock<(runs: RunRecord[], triggerTurn: boolean) => void>;
  let delivery: Delivery;

  beforeEach(() => {
    send = mock.fn((_runs: RunRecord[], _triggerTurn: boolean) => {});
    delivery = new Delivery(send);
  });

  it("sends an idle completion immediately and batches later completions until settlement", () => {
    const first = run();
    const second = run({ session: "session-2" });
    const third = run({ session: "session-3" });
    assert.equal(delivery.hasPending, false);
    assert.deepEqual(delivery.take(), []);

    delivery.finish(first);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[first], true]],
    );
    assert.equal(delivery.hasPending, false);

    delivery.finish(second);
    delivery.finish(third);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(delivery.hasPending, true);

    delivery.settled(false);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [
        [[first], true],
        [[second, third], true],
      ],
    );
    assert.equal(delivery.hasPending, false);
    delivery.settled(false);
    assert.equal(send.mock.callCount(), 2);
  });

  it("is busy and has drained the batch before invoking send", () => {
    const first = run();
    const second = run({ session: "session-2" });
    send.mock.mockImplementationOnce((runs) => {
      assert.deepEqual(runs, [first]);
      assert.equal(delivery.hasPending, false);
      delivery.finish(second);
    });

    delivery.finish(first);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(delivery.hasPending, true);
    delivery.settled(false);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [
        [[first], true],
        [[second], true],
      ],
    );
    assert.equal(delivery.hasPending, false);
  });

  it("holds completions after started and flushes them in enqueue order on normal settlement", () => {
    const first = run();
    const second = run({ session: "session-2" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);
    assert.equal(delivery.hasPending, true);
    assert.equal(send.mock.callCount(), 0);

    delivery.settled(false);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[first, second], true]],
    );
    assert.equal(delivery.hasPending, false);
  });

  for (const aborted of [false, true]) {
    it(`only wakes the parent for a late result after a normal settlement, aborted=${aborted}`, () => {
      const next = run();
      delivery.started();
      delivery.settled(aborted);
      assert.equal(send.mock.callCount(), 0);
      assert.equal(delivery.hasPending, false);

      delivery.finish(next);
      assert.deepEqual(
        send.mock.calls.map((call) => call.arguments),
        [[[next], !aborted]],
      );
    });
  }

  it("takes and clears the pending batch without sending or ending the busy period", () => {
    const first = run();
    const second = run({ session: "session-2" });
    const third = run({ session: "session-3" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);

    const taken = delivery.take();
    assert.deepEqual(taken, [first, second]);
    assert.equal(delivery.hasPending, false);
    assert.deepEqual(delivery.take(), []);
    assert.equal(send.mock.callCount(), 0);

    delivery.finish(third);
    assert.deepEqual(taken, [first, second]);
    assert.equal(delivery.hasPending, true);
    assert.equal(send.mock.callCount(), 0);
    delivery.settled(false);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[third], true]],
    );
  });

  it("takes only waited run objects and preserves the remaining order", async () => {
    const first = run();
    const returned = run({ session: "session-2" });
    const third = run({ session: "session-3" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(returned);
    delivery.finish(third);

    assert.ok((await delivery.awaitRuns([returned, run()])).finished.includes(returned));
    assert.equal(delivery.hasPending, true);
    assert.equal(send.mock.callCount(), 0);
    delivery.settled(false);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[first, third], true]],
    );
  });

  it("does not send a batch after a wait takes all pending runs", async () => {
    const returned = run();
    delivery.started();
    delivery.finish(returned);
    assert.deepEqual((await delivery.awaitRuns([returned])).finished, [returned]);
    assert.equal(delivery.hasPending, false);
    assert.deepEqual(delivery.take(), []);
    delivery.settled(false);
    assert.equal(send.mock.callCount(), 0);
  });

  it("drains pending completions in finish order without triggering a turn on abort", () => {
    const first = run();
    const second = run({ session: "session-2" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);
    assert.equal(send.mock.callCount(), 0);

    delivery.settled(true);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[first, second], false]],
    );
    assert.equal(delivery.hasPending, false);
    assert.deepEqual(delivery.pendingRuns(), []);
  });

  it("records late results silently after Esc until the next parent run", () => {
    const pending = run();
    const late = run({ session: "session-2" });
    const next = run({ session: "session-3" });
    delivery.started();
    delivery.finish(pending);
    delivery.settled(true);
    delivery.finish(late);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [
        [[pending], false],
        [[late], false],
      ],
    );
    assert.equal(delivery.hasPending, false);

    delivery.started();
    delivery.finish(next);
    assert.equal(send.mock.callCount(), 2);
    delivery.settled(false);
    assert.deepEqual(send.mock.calls.at(-1)?.arguments, [[next], true]);
  });

  it("discards pending runs and becomes idle on reset", () => {
    const previous = run();
    const next = run({ session: "session-2" });
    delivery.started();
    delivery.finish(previous);
    delivery.reset([]);
    assert.equal(delivery.hasPending, false);
    assert.deepEqual(delivery.take(), []);
    assert.equal(send.mock.callCount(), 0);

    delivery.finish(next);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[next], true]],
    );
    delivery.settled(false);
    assert.equal(send.mock.callCount(), 1);
  });

  it("sums every usage field without turns or contextTokens and claims only fresh runs across calls", async () => {
    const first = run();
    const second = run({
      session: "session-2",
      usage: { ...usage(2), turns: 3, contextTokens: 200 },
    });
    const third = run({
      session: "session-3",
      usage: { ...usage(4), turns: 5, contextTokens: 400 },
    });

    assert.deepEqual((await delivery.awaitRuns([])).usage, usage(0));
    assert.deepEqual((await delivery.awaitRuns([first, second])).usage, usage(3));
    assert.deepEqual((await delivery.awaitRuns([second, first])).usage, usage(0));
    assert.deepEqual((await delivery.awaitRuns([second, third])).usage, usage(4));
    assert.deepEqual((await delivery.awaitRuns([first, second, third])).usage, usage(0));
    assert.deepEqual(first.usage, { ...usage(), turns: 1, contextTokens: 100 });
    assert.deepEqual(second.usage, { ...usage(2), turns: 3, contextTokens: 200 });
    assert.deepEqual(third.usage, { ...usage(4), turns: 5, contextTokens: 400 });
  });

  it("claims separate runs in the same session independently and preserves claims across reset", async () => {
    const first = run();
    const next = run();
    assert.deepEqual((await delivery.awaitRuns([first])).usage, usage());
    delivery.reset([]);
    assert.deepEqual((await delivery.awaitRuns([first, next])).usage, usage());
    assert.deepEqual((await delivery.awaitRuns([first, next])).usage, usage(0));
  });

  it("counts sent, batched and pending runs when their usage is first claimed", async () => {
    const delivered = run();
    const taken = run({ session: "session-2" });
    const forgotten = run({ session: "session-3" });
    delivery.finish(delivered);
    delivery.finish(taken);
    assert.deepEqual(delivery.take(), [taken]);
    delivery.finish(forgotten);

    assert.deepEqual((await delivery.awaitRuns([delivered, taken, forgotten])).usage, usage(3));
    assert.deepEqual((await delivery.awaitRuns([delivered, taken, forgotten])).usage, usage(0));
  });

  it("returns a copy of pending runs without draining them", () => {
    const first = run();
    const second = run({ session: "session-2" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);

    const pending = delivery.pendingRuns();
    assert.deepEqual(pending, [first, second]);
    assert.equal(delivery.hasPending, true);
    assert.deepEqual(delivery.take(), [first, second]);
    assert.deepEqual(delivery.pendingRuns(), []);
  });

  it("resolves until='any' as soon as the first active run finishes and leaves remaining runs deliverable", async () => {
    const first = active({
      session: "session-1",
      usage: { ...usage(2), turns: 1, contextTokens: 100 },
    });
    const second = active({
      session: "session-2",
      usage: { ...usage(3), turns: 1, contextTokens: 100 },
    });
    const waiting = delivery.awaitRuns([first, second], undefined, undefined, "any");

    delivery.finish(second.run);
    const result = await waiting;
    assert.deepEqual(result, {
      reason: "any",
      finished: [second.run],
      unfinished: [first],
      usage: usage(3),
    });
    assert.equal(send.mock.callCount(), 0);

    // Unsubscribed run still reaches follow-up delivery when it finishes later.
    delivery.finish(first.run);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[first.run], true]],
    );
  });

  it("returns immediately for until='any' when one target already finished, claiming only it", async () => {
    const doneRun = run({
      session: "session-1",
      usage: { ...usage(2), turns: 1, contextTokens: 100 },
    });
    const stillRunning = active({
      session: "session-2",
      usage: { ...usage(4), turns: 1, contextTokens: 100 },
    });
    delivery.started();
    delivery.finish(doneRun);

    const result = await delivery.awaitRuns(
      [stillRunning, doneRun],
      undefined,
      AbortSignal.abort(),
      "any",
    );
    assert.deepEqual(result, {
      reason: "any",
      finished: [doneRun],
      unfinished: [stillRunning],
      usage: usage(2),
    });
    assert.equal(delivery.hasPending, false);

    delivery.finish(stillRunning.run);
    assert.deepEqual(delivery.pendingRuns(), [stillRunning.run]);
    delivery.settled(false);
    assert.deepEqual(
      send.mock.calls.map((call) => call.arguments),
      [[[stillRunning.run], true]],
    );
  });

  it("reports reason='complete' for until='any' when no targeted run remains unfinished", async () => {
    const only = active({ session: "session-1" });
    const waiting = delivery.awaitRuns([only], undefined, undefined, "any");
    delivery.finish(only.run);
    assert.deepEqual(await waiting, {
      reason: "complete",
      finished: [only.run],
      unfinished: [],
      usage: usage(),
    });
  });

  it("keeps a concurrent until='all' waiter subscribed after an until='any' waiter finishes", async () => {
    const first = active({ session: "session-1" });
    const second = active({ session: "session-2" });
    const anyWait = delivery.awaitRuns([first, second], undefined, undefined, "any");
    const allWait = delivery.awaitRuns([first, second], undefined, undefined, "all");

    delivery.finish(first.run);
    const anyResult = await anyWait;
    assert.deepEqual(
      { reason: anyResult.reason, finished: anyResult.finished, unfinished: anyResult.unfinished },
      {
        reason: "any",
        finished: [first.run],
        unfinished: [second],
      },
    );

    delivery.finish(second.run);
    const allResult = await allWait;
    assert.deepEqual(
      { reason: allResult.reason, finished: allResult.finished, unfinished: allResult.unfinished },
      {
        reason: "complete",
        finished: [first.run, second.run],
        unfinished: [],
      },
    );
    assert.equal(send.mock.callCount(), 0);
  });
});
