/**
 * How background results reach the main agent, and how their usage is counted once.
 *
 * The parent can finish its own work before its children. At a natural turn end, wait for their publication
 * without taking their results or usage. Settlement delivers unclaimed results in one message. After Esc,
 * even late results go into the conversation without starting another turn until the parent starts again.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ActiveRun, RunRecord } from "./runner.ts";
import { addUsage, emptyUsage } from "./usage.ts";

export type WaitMode = "all" | "any";

type Target = ActiveRun | RunRecord;
type WaitEnd =
  | { reason: "complete"; unfinished: [] }
  | { reason: "any" | "timeout" | "interrupted"; unfinished: ActiveRun[] };
type WaitResult = WaitEnd & { finished: RunRecord[]; readonly usage: Usage };
type Receive = (run: RunRecord) => void;

export class Delivery {
  private pending: RunRecord[] = [];
  private parent: "idle" | "busy" | "paused" = "idle";
  private join?: { remaining: Set<RunRecord>; resume: () => void; inputQueued: () => boolean };
  private readonly subscriptions = new Map<RunRecord, Set<Receive>>();
  private readonly retired = new WeakSet<RunRecord>();
  /**
   * Runs whose usage is claimed for a tool result, so nested spend is counted once. A follow-up message
   * does not count: Pi totals no usage of custom messages, and gives extensions no other way to record it.
   */
  private readonly reported = new WeakSet<RunRecord>();

  /** `send` puts the runs in one message, which starts a turn when `triggerTurn` is set. */
  private readonly send: (runs: RunRecord[], triggerTurn: boolean) => void;

  constructor(send: (runs: RunRecord[], triggerTurn: boolean) => void) {
    this.send = send;
  }

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** Completed runs waiting for follow-up delivery, oldest first. */
  pendingRuns(): readonly RunRecord[] {
    return [...this.pending];
  }

  /** Pi runs one turn at a time. Input and Esc can release it while children keep running. */
  joinAtTurnEnd(
    active: readonly ActiveRun[],
    inputQueued: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> | undefined {
    if (active.length === 0 || signal?.aborted || inputQueued()) return;
    return new Promise<void>((resolve) => {
      const resume = () => {
        signal?.removeEventListener("abort", resume);
        this.join = undefined;
        resolve();
      };
      this.join = { remaining: new Set(active.map(({ run }) => run)), inputQueued, resume };
      signal?.addEventListener("abort", resume, { once: true });
    });
  }

  /**
   * Pi emits input before other handlers can consume it. Check once after dispatch, then on child activity
   * in case an asynchronous handler delayed queueing. Extensions don't receive the SDK's queue_update.
   */
  inputReceived(): void {
    if (this.join) setImmediate(() => this.checkInput());
  }

  checkInput(): void {
    const join = this.join;
    if (join?.inputQueued()) join.resume();
  }

  /**
   * With `until: "any"`, finished runs whose result was already delivered are left out while another target
   * is unfinished or undelivered, so repeating a call with the same sessions waits for the next result.
   */
  awaitRuns(
    requested: readonly Target[],
    timeoutSeconds?: number,
    interrupt?: AbortSignal,
    until: WaitMode = "all",
  ): Promise<WaitResult> {
    const undelivered = requested.filter(
      (target) => "run" in target || this.pending.includes(target),
    );
    const targets = until === "any" && undelivered.length > 0 ? undelivered : requested;
    return new Promise((resolve) => {
      const remaining = new Set<RunRecord>();
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => end("interrupted");
      const receive: Receive = (run) => {
        remaining.delete(run);
        if (remaining.size === 0) end("complete");
        else if (until === "any") end("any");
      };
      const end = (reason: WaitEnd["reason"]) => {
        clearTimeout(timer);
        interrupt?.removeEventListener("abort", onAbort);
        const finished: RunRecord[] = [];
        const unfinished: ActiveRun[] = [];
        for (const target of targets) {
          if (!("run" in target)) {
            finished.push(target);
          } else if (!remaining.has(target.run)) {
            finished.push(target.run);
          } else {
            unfinished.push(target);
            const subscribers = this.subscriptions.get(target.run);
            if (subscribers?.delete(receive) && subscribers.size === 0)
              this.subscriptions.delete(target.run);
          }
        }
        const outcome: WaitEnd =
          reason === "complete" ? { reason, unfinished: [] } : { reason, unfinished };
        resolve({ ...outcome, finished, usage: this.claimUsage(finished) });
      };

      let alreadyFinished = false;
      for (const target of targets) {
        if (!("run" in target)) {
          alreadyFinished = true;
          const index = this.pending.indexOf(target);
          if (index >= 0) this.pending.splice(index, 1);
          continue;
        }
        const { run } = target;
        remaining.add(run);
        const subscribers = this.subscriptions.get(run) ?? new Set<Receive>();
        subscribers.add(receive);
        this.subscriptions.set(run, subscribers);
      }
      if (remaining.size === 0) return end("complete");
      if (until === "any" && alreadyFinished) return end("any");
      if (interrupt?.aborted) return onAbort();
      interrupt?.addEventListener("abort", onAbort, { once: true });
      if (timeoutSeconds !== undefined)
        timer = setTimeout(() => end("timeout"), timeoutSeconds * 1000);
    });
  }

  finish(run: RunRecord): void {
    const join = this.join;
    if (join?.remaining.delete(run) && join.remaining.size === 0) join.resume();

    const subscribers = this.subscriptions.get(run);
    if (subscribers) {
      this.subscriptions.delete(run);
      for (const receive of subscribers) receive(run);
      return;
    }
    if (this.retired.has(run)) return;
    this.pending.push(run);
    this.flush();
  }

  /** Takes the waiting results, for a message the caller sends itself. */
  take(): RunRecord[] {
    const runs = this.pending;
    this.pending = [];
    return runs;
  }

  started(): void {
    this.parent = "busy";
  }

  settled(aborted: boolean): void {
    this.parent = aborted ? "paused" : "idle";
    this.flush();
  }

  /** The branch changed: the previous branch's results belong to it. */
  reset(retiring: readonly ActiveRun[]): void {
    this.join?.resume();
    this.parent = "idle";
    this.pending = [];
    for (const { run } of retiring) this.retired.add(run);
  }

  /** Usage of runs not yet reported by an earlier tool result. */
  private claimUsage(runs: readonly RunRecord[]): Usage {
    const { turns: _turns, contextTokens: _context, ...usage } = emptyUsage();
    for (const run of runs) {
      if (this.reported.has(run)) continue;
      this.reported.add(run);
      addUsage(usage, run.usage);
    }
    return usage;
  }

  private flush(): void {
    if (this.parent === "busy" || !this.hasPending) return;
    const triggerTurn = this.parent === "idle";
    if (triggerTurn) this.parent = "busy";
    this.send(this.take(), triggerTurn);
  }
}
