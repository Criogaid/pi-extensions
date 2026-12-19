/**
 * Running tasks in subagent sessions: which sessions exist, what each is running, and the turns themselves.
 * Sessions stay open between dispatches so a later call can continue the same conversation.
 *
 * Abort forwarding and the end-of-turn failure checks are adapted from tintinweb/pi-subagents
 * (agent-runner.ts, MIT); the usage accounting and display items come from Pi's official
 * examples/extensions/subagent (MIT).
 */

import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Limiter } from "../core/limiter.ts";
import type { Delivery } from "./delivery.ts";
import { SubagentError } from "./errors.ts";
import { checkMcpTools } from "./mcp.ts";
import { SUBAGENT_TOOL } from "./names.ts";
import { type ActiveRun, isFinished, type RunRecord } from "./run.ts";
import {
  type BoundSpec,
  checkSession,
  closeSession,
  type Host,
  openSession,
  type SessionResource,
} from "./session.ts";
import type { SessionSpec } from "./spec.ts";
import { addUsage, emptyUsage } from "./usage.ts";

/** Runs allowed to talk to a model at once across dispatches. */
export const MAX_CONCURRENT_RUNS = 4;

type LastRun = { readonly record: RunRecord; readonly ranMs?: number };

interface Slot {
  resource: SessionResource;
  execution?: { active: ActiveRun; done: Promise<void> };
  last?: LastRun;
}

export interface SteerFailure {
  session: string;
  name: string;
  error: "STEER_FAILED";
  message: string;
}

export interface SteerBatchResult {
  steered: RunRecord[];
  skipped: SessionSpec[];
  failures: SteerFailure[];
}

export class SubagentRegistry {
  private readonly slots = new Map<string, Slot>();
  private readonly limiter = new Limiter(MAX_CONCURRENT_RUNS);
  private restoreGeneration = 0;
  private cleanup = Promise.resolve();
  private shutDown = false;

  private readonly onChange: () => void;
  private readonly persist: (spec: BoundSpec) => void;
  private readonly results: Pick<Delivery, "finish" | "reset">;

  constructor(
    onChange: () => void,
    persist: (spec: BoundSpec) => void,
    results: Pick<Delivery, "finish" | "reset">,
  ) {
    this.onChange = onChange;
    this.persist = persist;
    this.results = results;
  }

  /** Retire the current branch's sessions. Shutdown permanently closes the registry. */
  async replaceBranch(specs?: Iterable<SessionSpec>): Promise<void> {
    if (specs === undefined) this.shutDown = true;
    const generation = ++this.restoreGeneration;
    const slots = [...this.slots.values()];
    const retiring = slots.flatMap(({ execution }) => (execution ? [execution] : []));
    this.slots.clear();
    this.results.reset(retiring.map(({ active }) => active));

    const closing = this.closeSlots(
      slots,
      retiring.map(({ done }) => done),
    );
    const cleanup = Promise.allSettled([this.cleanup, closing]);
    // Publish the wait before abort listeners run. Each transition reports its own cleanup error.
    this.cleanup = cleanup.then(() => undefined);
    for (const { active } of retiring) active.controller.abort();

    const [, closed] = await cleanup;
    if (!this.shutDown && specs && generation === this.restoreGeneration) {
      for (const spec of specs) this.slots.set(spec.id, { resource: { state: "cold", spec } });
      this.onChange();
    }
    if (closed.status === "rejected") throw closed.reason;
  }

  specs(): SessionSpec[] {
    return [...this.slots.values()].map((slot) => slot.resource.spec);
  }

  toolScope(id: string): readonly string[] | undefined {
    const resource = this.slots.get(id)?.resource;
    if (!resource) return undefined;
    return resource.state === "cold" ? resource.spec.tools : resource.parentTools.names;
  }

  lastRun(id: string): LastRun | undefined {
    return this.slots.get(id)?.last;
  }

  activeRun(id: string): ActiveRun | undefined {
    return this.slots.get(id)?.execution?.active;
  }

  activeRuns(): ActiveRun[] {
    return [...this.slots.values()].flatMap(({ execution }) =>
      execution ? [execution.active] : [],
    );
  }

  /** Register a new session. Nothing is created on disk until its first run starts. */
  create(spec: Omit<SessionSpec, "id" | "file" | "runtime">): string {
    if (this.shutDown) throw sessionsShutDown();
    const id = randomUUID().slice(0, 8);
    this.slots.set(id, { resource: { state: "cold", spec: { ...spec, id } } });
    return id;
  }

  /**
   * Check that a session can continue now: it is idle, and its runtime config is still the one it was first
   * opened with. A session's settings are fixed, so one whose runtime would change is refused, not rebuilt.
   */
  checkContinuable(host: Host, id: string): void {
    checkSession(host, this.requireIdle(id).resource);
  }

  start(host: Host, id: string, task: string, dispatchId?: string): ActiveRun {
    const slot = this.requireIdle(id);
    const { spec } = slot.resource;
    const run: ActiveRun["run"] = {
      ...(dispatchId !== undefined ? { dispatchId } : {}),
      session: id,
      name: spec.name,
      task,
      status: "queued",
      agent: spec.agent,
      model: spec.model,
      thinking: spec.thinking,
      cwd: spec.cwd,
      role: spec.role,
      tools: spec.tools,
      items: [],
      output: "",
      usage: emptyUsage(),
    };
    const active: ActiveRun = {
      run,
      controller: new AbortController(),
      steering: [],
      tools: new Map(),
    };
    slot.execution = { active, done: this.execute(host, slot, active) };
    this.onChange();
    return active;
  }

  /** Validate all ids first. An SDK rejection for one target must not hide the others' outcomes. */
  async steer(ids: readonly string[], text: string): Promise<SteerBatchResult> {
    const slots = [...new Set(ids)].map((id) => this.require(id));
    const sent = await Promise.allSettled(
      slots.map(async ({ resource, execution }) => {
        const active = execution?.active;
        if (!active || isFinished(active.run) || active.controller.signal.aborted) return;
        if (resource.state === "cold") {
          active.steering.push(text);
          return active.run;
        }
        // A run can end while an input hook is still in flight, and then drops the message.
        const ended = () => isFinished(active.run) || active.controller.signal.aborted;
        return enqueueSteering(active, async () => {
          if (ended()) return;
          await steerSession(resource.session, text);
          return ended() ? undefined : active.run;
        });
      }),
    );
    const steered: RunRecord[] = [];
    const skipped: SessionSpec[] = [];
    const failures: SteerFailure[] = [];
    for (const [index, outcome] of sent.entries()) {
      const { id, name } = slots[index].resource.spec;
      if (outcome.status === "rejected") {
        const cause: unknown = outcome.reason;
        failures.push({
          session: id,
          name,
          error: "STEER_FAILED",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      } else if (outcome.value) steered.push(outcome.value);
      else skipped.push(slots[index].resource.spec);
    }
    if (steered.length === 0 && failures.length === 0) {
      throw new SubagentError(
        "NO_RUNNING_SUBAGENTS",
        `Not running: ${skipped.map(({ id }) => id).join(", ")}. Continue a finished session with ${SUBAGENT_TOOL}.`,
        { skipped: skipped.map(({ id }) => id) },
      );
    }
    return { steered, skipped, failures };
  }

  private async closeSlots(slots: readonly Slot[], runs: readonly Promise<void>[]): Promise<void> {
    await Promise.all(runs);
    const results = await Promise.allSettled(
      slots.flatMap(({ resource }) =>
        resource.state === "cold" ? [] : [closeSession(resource.session)],
      ),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length > 0) throw new AggregateError(errors, "Failed to close subagent sessions.");
  }

  private require(id: string): Slot {
    const slot = this.slots.get(id);
    if (!slot)
      throw new SubagentError("UNKNOWN_SESSION", `Unknown subagent session "${id}".`, {
        session: id,
      });
    return slot;
  }

  private requireIdle(id: string): Slot {
    const slot = this.require(id);
    if (slot.execution)
      throw new SubagentError("SESSION_BUSY", `Subagent session ${id} is already running.`, {
        session: id,
      });
    return slot;
  }

  private async execute(host: Host, slot: Slot, active: ActiveRun): Promise<void> {
    const { run, controller } = active;
    let release: (() => void) | undefined;
    try {
      release = await this.limiter.acquire(controller.signal);
      controller.signal.throwIfAborted();
      run.status = "running";
      run.startedAt = Date.now();
      // Opening the session can be slow too; a peek counts quiet time from the start.
      active.lastEventAt = run.startedAt;
      this.onChange();
      controller.signal.throwIfAborted();
      const resource =
        slot.resource.state === "cold"
          ? await openSession(host, slot.resource.spec)
          : slot.resource;
      if (this.slots.get(resource.spec.id) !== slot) {
        await closeSession(resource.session);
        throw sessionsShutDown();
      }
      if (slot.resource.state !== "cold") resource.parentTools.rebind(host.parent.executeTool);
      slot.resource = resource;
      const { session, spec } = resource;
      checkMcpTools(session, spec.id);
      // A stop during setup fired before runTurn listens for it.
      controller.signal.throwIfAborted();
      if (active.steering.length > 0) {
        // Publish the whole batch before its first hook can yield to a live steer.
        await enqueueSteering(active, async () => {
          for (const text of active.steering.splice(0)) await steerSession(session, text);
        });
      }
      controller.signal.throwIfAborted();
      if (resource.state === "pending") {
        this.persist(spec);
        resource.state = "recorded";
      }
      await runTurn(session, active, this.onChange);
    } catch (error) {
      run.status = controller.signal.aborted ? "aborted" : "failed";
      run.error = error instanceof Error ? error.message : String(error);
      if (run.status === "failed")
        run.errorCode = error instanceof SubagentError ? error.code : "RUN_FAILED";
    } finally {
      release?.();
      // Failures reach steer's caller; wait here so late input hooks cannot refill the cleared queue.
      await Promise.allSettled([active.steeringTail]);
      const { resource } = slot;
      if (resource.state !== "cold") resource.session.clearQueue();
      slot.last = {
        record: run,
        ranMs: run.startedAt === undefined ? undefined : Date.now() - run.startedAt,
      };
      slot.execution = undefined;
      this.results.finish(run);
      this.onChange();
    }
  }
}

function sessionsShutDown(): Error {
  return new SubagentError("SESSIONS_SHUT_DOWN", "Subagent sessions were shut down.");
}

function enqueueSteering<T>(active: ActiveRun, send: () => Promise<T>): Promise<T> {
  // Each send owns its failure, so a later send can proceed once the previous one settles.
  const sending = (active.steeringTail ?? Promise.resolve()).then(send, send);
  active.steeringTail = sending;
  return sending;
}

/** Queue instructions as Pi's steering message, from an extension as the task is. */
async function steerSession(session: AgentSession, text: string): Promise<void> {
  await session.steer(text, undefined, { source: "extension" });
}

async function runTurn(session: AgentSession, active: ActiveRun, onChange: () => void) {
  const { run, tools } = active;
  const signal = active.controller.signal;
  // Taken from events, not from `session.messages`, which a compaction during the run rewrites.
  let last: AssistantMessage | undefined;
  // Pi appends the assistant message after message_end, before tool_execution_start or turn_end.
  const refreshContext = () => {
    run.usage.contextTokens = session.getContextUsage()?.tokens ?? 0;
    onChange();
  };
  const unsubscribe = session.subscribe((event) => {
    active.lastEventAt = Date.now();
    // A stop while an input hook ran was undone when the run started; repeat it.
    if (event.type === "agent_start" && signal.aborted) void session.abort();
    else if (event.type === "tool_execution_start") {
      tools.set(event.toolCallId, { startedAt: Date.now(), output: "" });
      refreshContext();
    } else if (event.type === "tool_execution_update") {
      const progress = tools.get(event.toolCallId);
      if (progress) progress.output = outputTail(event.partialResult);
    } else if (event.type === "tool_execution_end") {
      const progress = tools.get(event.toolCallId);
      if (progress)
        Object.assign(progress, {
          endedAt: Date.now(),
          isError: event.isError,
          output: outputTail(event.result),
        });
    } else if (event.type === "compaction_end" && event.result) {
      if (event.result.usage) addUsage(run.usage, event.result.usage);
      refreshContext();
    } else if (
      event.type === "message_end" &&
      event.message.role === "toolResult" &&
      event.message.usage
    ) {
      addUsage(run.usage, event.message.usage);
      onChange();
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      last = event.message;
      recordAssistant(run, last);
      onChange();
    } else if (event.type === "turn_end" && event.message.role === "assistant") {
      refreshContext();
    }
  });
  const onAbort = () => void session.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await session.prompt(run.task, { expandPromptTemplates: false, source: "extension" });
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
  }
  if (signal.aborted || last?.stopReason === "aborted") {
    run.status = "aborted";
  } else if (last?.stopReason === "error") {
    run.status = "failed";
    run.errorCode = "PROVIDER_ERROR";
    run.error = last.errorMessage?.trim() || "Provider error with no output.";
  } else if (last?.stopReason === "length") {
    run.status = "failed";
    run.errorCode = "OUTPUT_TOKEN_LIMIT";
    run.error = "The output token limit cut the reply short.";
  } else {
    run.status = "done";
  }
}

const PROGRESS_OUTPUT_CHARS = 2000;

/** The last {@link PROGRESS_OUTPUT_CHARS} characters of a tool result's text, cut at code points. */
function outputTail(result: AgentToolResult<unknown>): string {
  const chars = [...contentText(result.content)];
  return chars.slice(-PROGRESS_OUTPUT_CHARS).join("");
}

/** The run's output is its last non-empty text; a final message with only tool calls keeps the earlier one. */
function recordAssistant(run: RunRecord, message: AssistantMessage): void {
  run.usage.turns++;
  if (message.usage) addUsage(run.usage, message.usage);
  run.model = `${message.provider}/${message.model}`;
  run.output = contentText(message.content).trim() || run.output;
  for (const part of message.content) {
    if (part.type === "text" && part.text.trim()) run.items.push({ type: "text", text: part.text });
    else if (part.type === "toolCall") {
      run.items.push({ type: "toolCall", id: part.id, name: part.name, args: part.arguments });
    }
  }
}
