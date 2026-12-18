import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { Delivery } from "../src/delivery.js";
import type { ActiveRun, RunRecord } from "../src/runner.js";
import { usage } from "./fixtures.js";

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
    send = vi.fn();
    delivery = new Delivery(send);
  });

  it("sends an idle completion immediately and batches later completions until settlement", () => {
    const first = run();
    const second = run({ session: "session-2" });
    const third = run({ session: "session-3" });
    expect(delivery.hasPending).toBe(false);
    expect(delivery.take()).toEqual([]);

    delivery.finish(first);
    expect(send).toHaveBeenCalledExactlyOnceWith([first], true);
    expect(delivery.hasPending).toBe(false);

    delivery.finish(second);
    delivery.finish(third);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery.hasPending).toBe(true);

    delivery.settled(false);
    expect(send.mock.calls).toEqual([
      [[first], true],
      [[second, third], true],
    ]);
    expect(delivery.hasPending).toBe(false);
    delivery.settled(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("is busy and has drained the batch before invoking send", () => {
    const first = run();
    const second = run({ session: "session-2" });
    send.mockImplementationOnce((runs) => {
      expect(runs).toEqual([first]);
      expect(delivery.hasPending).toBe(false);
      delivery.finish(second);
    });

    delivery.finish(first);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery.hasPending).toBe(true);
    delivery.settled(false);
    expect(send.mock.calls).toEqual([
      [[first], true],
      [[second], true],
    ]);
    expect(delivery.hasPending).toBe(false);
  });

  it("holds completions after started and flushes them in enqueue order on normal settlement", () => {
    const first = run();
    const second = run({ session: "session-2" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);
    expect(delivery.hasPending).toBe(true);
    expect(send).not.toHaveBeenCalled();

    delivery.settled(false);
    expect(send).toHaveBeenCalledExactlyOnceWith([first, second], true);
    expect(delivery.hasPending).toBe(false);
  });

  it.each([false, true])(
    "only wakes the parent for a late result after a normal settlement, aborted=%s",
    (aborted) => {
      const next = run();
      delivery.started();
      delivery.settled(aborted);
      expect(send).not.toHaveBeenCalled();
      expect(delivery.hasPending).toBe(false);

      delivery.finish(next);
      expect(send).toHaveBeenCalledExactlyOnceWith([next], !aborted);
    },
  );

  it("takes and clears the pending batch without sending or ending the busy period", () => {
    const first = run();
    const second = run({ session: "session-2" });
    const third = run({ session: "session-3" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);

    const taken = delivery.take();
    expect(taken).toEqual([first, second]);
    expect(delivery.hasPending).toBe(false);
    expect(delivery.take()).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    delivery.finish(third);
    expect(taken).toEqual([first, second]);
    expect(delivery.hasPending).toBe(true);
    expect(send).not.toHaveBeenCalled();
    delivery.settled(false);
    expect(send).toHaveBeenCalledExactlyOnceWith([third], true);
  });

  it("takes only waited run objects and preserves the remaining order", async () => {
    const first = run();
    const returned = run({ session: "session-2" });
    const third = run({ session: "session-3" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(returned);
    delivery.finish(third);

    expect((await delivery.awaitRuns([returned, run()])).finished).toContain(returned);
    expect(delivery.hasPending).toBe(true);
    expect(send).not.toHaveBeenCalled();
    delivery.settled(false);
    expect(send).toHaveBeenCalledExactlyOnceWith([first, third], true);
  });

  it("does not send a batch after a wait takes all pending runs", async () => {
    const returned = run();
    delivery.started();
    delivery.finish(returned);
    expect((await delivery.awaitRuns([returned])).finished).toEqual([returned]);
    expect(delivery.hasPending).toBe(false);
    expect(delivery.take()).toEqual([]);
    delivery.settled(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("drains pending completions in finish order without triggering a turn on abort", () => {
    const first = run();
    const second = run({ session: "session-2" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);
    expect(send).not.toHaveBeenCalled();

    delivery.settled(true);
    expect(send).toHaveBeenCalledExactlyOnceWith([first, second], false);
    expect(delivery.hasPending).toBe(false);
    expect(delivery.pendingRuns()).toEqual([]);
  });

  it("records late results silently after Esc until the next parent run", () => {
    const pending = run();
    const late = run({ session: "session-2" });
    const next = run({ session: "session-3" });
    delivery.started();
    delivery.finish(pending);
    delivery.settled(true);
    delivery.finish(late);
    expect(send.mock.calls).toEqual([
      [[pending], false],
      [[late], false],
    ]);
    expect(delivery.hasPending).toBe(false);

    delivery.started();
    delivery.finish(next);
    expect(send).toHaveBeenCalledTimes(2);
    delivery.settled(false);
    expect(send).toHaveBeenLastCalledWith([next], true);
  });

  it("discards pending runs and becomes idle on reset", () => {
    const previous = run();
    const next = run({ session: "session-2" });
    delivery.started();
    delivery.finish(previous);
    delivery.reset([]);
    expect(delivery.hasPending).toBe(false);
    expect(delivery.take()).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    delivery.finish(next);
    expect(send).toHaveBeenCalledExactlyOnceWith([next], true);
    delivery.settled(false);
    expect(send).toHaveBeenCalledTimes(1);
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

    expect((await delivery.awaitRuns([])).usage).toEqual(usage(0));
    expect((await delivery.awaitRuns([first, second])).usage).toEqual(usage(3));
    expect((await delivery.awaitRuns([second, first])).usage).toEqual(usage(0));
    expect((await delivery.awaitRuns([second, third])).usage).toEqual(usage(4));
    expect((await delivery.awaitRuns([first, second, third])).usage).toEqual(usage(0));
    expect(first.usage).toEqual({ ...usage(), turns: 1, contextTokens: 100 });
    expect(second.usage).toEqual({ ...usage(2), turns: 3, contextTokens: 200 });
    expect(third.usage).toEqual({ ...usage(4), turns: 5, contextTokens: 400 });
  });

  it("claims separate runs in the same session independently and preserves claims across reset", async () => {
    const first = run();
    const next = run();
    expect((await delivery.awaitRuns([first])).usage).toEqual(usage());
    delivery.reset([]);
    expect((await delivery.awaitRuns([first, next])).usage).toEqual(usage());
    expect((await delivery.awaitRuns([first, next])).usage).toEqual(usage(0));
  });

  it("counts sent, batched and pending runs when their usage is first claimed", async () => {
    const delivered = run();
    const taken = run({ session: "session-2" });
    const forgotten = run({ session: "session-3" });
    delivery.finish(delivered);
    delivery.finish(taken);
    expect(delivery.take()).toEqual([taken]);
    delivery.finish(forgotten);

    expect((await delivery.awaitRuns([delivered, taken, forgotten])).usage).toEqual(usage(3));
    expect((await delivery.awaitRuns([delivered, taken, forgotten])).usage).toEqual(usage(0));
  });

  it("returns a copy of pending runs without draining them", () => {
    const first = run();
    const second = run({ session: "session-2" });
    delivery.started();
    delivery.finish(first);
    delivery.finish(second);

    const pending = delivery.pendingRuns();
    expect(pending).toEqual([first, second]);
    expect(delivery.hasPending).toBe(true);
    expect(delivery.take()).toEqual([first, second]);
    expect(delivery.pendingRuns()).toEqual([]);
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
    expect(result).toEqual({
      reason: "any",
      finished: [second.run],
      unfinished: [first],
      usage: usage(3),
    });
    expect(send).not.toHaveBeenCalled();

    // Unsubscribed run still reaches follow-up delivery when it finishes later.
    delivery.finish(first.run);
    expect(send).toHaveBeenCalledExactlyOnceWith([first.run], true);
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
    expect(result).toEqual({
      reason: "any",
      finished: [doneRun],
      unfinished: [stillRunning],
      usage: usage(2),
    });
    expect(delivery.hasPending).toBe(false);

    delivery.finish(stillRunning.run);
    expect(delivery.pendingRuns()).toEqual([stillRunning.run]);
    delivery.settled(false);
    expect(send).toHaveBeenCalledExactlyOnceWith([stillRunning.run], true);
  });

  it("reports reason='complete' for until='any' when no targeted run remains unfinished", async () => {
    const only = active({ session: "session-1" });
    const waiting = delivery.awaitRuns([only], undefined, undefined, "any");
    delivery.finish(only.run);
    expect(await waiting).toEqual({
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
    expect(anyResult).toMatchObject({ reason: "any", finished: [first.run], unfinished: [second] });

    delivery.finish(second.run);
    const allResult = await allWait;
    expect(allResult).toMatchObject({
      reason: "complete",
      finished: [first.run, second.run],
      unfinished: [],
    });
    expect(send).not.toHaveBeenCalled();
  });
});
