/**
 * Subagent sessions: in-process `AgentSession`s created through Pi's SDK, persisted by Pi's own
 * `SessionManager`, and kept alive between dispatches so a later call can continue the same
 * conversation.
 *
 * Session construction, abort forwarding and the end-of-turn failure checks are adapted from
 * tintinweb/pi-subagents (agent-runner.ts, MIT); the usage accounting and display items come from
 * Pi's official examples/extensions/subagent (MIT).
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, contentText, type Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  hasTrustRequiringProjectResources,
  type ModelRegistry,
  ProjectTrustStore,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Delivery } from "./delivery.ts";
import { type RunErrorCode, SubagentError } from "./errors.ts";
import { Limiter } from "../core/limiter.ts";
import { checkMcpTools, type ParentCall, ParentTools } from "./mcp.ts";
import { OWN_TOOLS, SUBAGENT_TOOL, WORKFLOW_SKILL } from "./names.ts";
import type { SessionSpec } from "./spec.ts";
import { addUsage, emptyUsage, type UsageStats } from "./usage.ts";

/** Runs allowed to talk to a model at once across dispatches. */
export const MAX_CONCURRENT_RUNS = 4;

export type RunStatus = "queued" | "running" | "done" | "failed" | "aborted";

export type DisplayItem =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; args: Record<string, unknown> };

/** A tool call while its run lives: when it ran and the end of its output. Not kept in the run record. */
interface ToolProgress {
  startedAt: number;
  /** Absent while it runs. */
  endedAt?: number;
  isError?: boolean;
  /** The last {@link PROGRESS_OUTPUT_CHARS} characters of its output: partial while it runs. */
  output: string;
}

const PROGRESS_OUTPUT_CHARS = 2000;

/** One task sent to one subagent session. Plain data: it travels in tool details and custom messages. */
export interface RunRecord {
  dispatchId?: string;
  session: string;
  name: string;
  task: string;
  status: RunStatus;
  /** The agent its session was started as. */
  agent?: string;
  /** When it started running, in ms since the epoch; absent while queued. */
  startedAt?: number;
  // The session's scope it was dispatched with, shown on its expanded card.
  model?: string;
  thinking?: ThinkingLevel;
  /** Dispatch scope fields are absent in results saved before scope display was added. */
  cwd?: string;
  role?: string;
  tools?: string[];
  items: DisplayItem[];
  output: string;
  error?: string;
  errorCode?: RunErrorCode;
  usage: UsageStats;
}

/** Pi's built-in extensions the parent session loaded. A subagent never gets one the parent lacks. */
interface Builtins {
  codemode: boolean;
  toolSearch: boolean;
}

/** Values captured from the dispatching tool call, so background work never touches a stale context. */
export interface Host {
  modelRegistry: ModelRegistry;
  cwd: string;
  projectTrusted: boolean;
  parentSessionFile?: string;
  parentSessionDir: string;
  builtins: Builtins;
  /** Context of the dispatching `subagent` call; the subagent's MCP tools run through it. */
  parent: ParentCall;
  /**
   * Extensions a subagent must not load: this one, and the providers of the parent's MCP tools, whose own
   * implementations would run in the subagent instead of through the parent.
   */
  excludedExtensions: string[];
}

export interface ActiveRun {
  run: RunRecord & Pick<SessionSpec, "tools" | "cwd">;
  controller: AbortController;
  /** Instructions given before the run's session was open, handed to it once it is. */
  steering: string[];
  /** Settles after every scheduled SDK input hook for the run. */
  steeringTail?: Promise<unknown>;
  /** Progress of its tool calls by id, for a peek while it runs. */
  tools: Map<string, ToolProgress>;
  /** When its session last emitted any event, so a peek can tell a stall from slow work. */
  lastEventAt?: number;
}

type BoundSpec = SessionSpec & { readonly runtime: string };
type LiveResource = {
  state: "pending" | "recorded";
  readonly spec: BoundSpec;
  readonly session: AgentSession;
  readonly parentTools: ParentTools;
};
type Resource = { readonly state: "cold"; readonly spec: SessionSpec } | LiveResource;
type LastRun = { readonly record: RunRecord; readonly ranMs?: number };

interface Slot {
  resource: Resource;
  execution?: { active: ActiveRun; done: Promise<void> };
  last?: LastRun;
}

export function isFinished(run: RunRecord): boolean {
  return run.status === "done" || run.status === "failed" || run.status === "aborted";
}

/** Accepts `provider/id` or a bare id (which may contain `/`) that names exactly one available model. */
export function resolveModel(registry: ModelRegistry, ref: string): Model<Api> {
  const available = registry.getAvailable();
  const exact = available.find((m) => modelRef(m) === ref);
  if (exact) return exact;
  const matches = available.filter((m) => m.id === ref);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new SubagentError(
      "AMBIGUOUS_MODEL",
      `Model "${ref}" is ambiguous: ${matches.map(modelRef).join(", ")}. Use provider/id.`,
      { model: ref },
    );
  }
  throw new SubagentError("UNKNOWN_MODEL", `Unknown or unavailable model "${ref}".`, {
    model: ref,
  });
}

export function modelRef(model: Model<Api>): string {
  return `${model.provider}/${model.id}`;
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
    const slot = this.require(id);
    if (slot.execution) {
      throw new SubagentError("SESSION_BUSY", `Subagent session ${id} is already running.`, {
        session: id,
      });
    }
    const { spec } = slot.resource;
    if (spec.runtime !== undefined && spec.runtime !== digest(runtimeConfig(host, spec))) {
      throw runtimeChanged(id);
    }
    if (slot.resource.state === "cold") checkColdSession(spec);
  }

  start(host: Host, id: string, task: string, dispatchId?: string): ActiveRun {
    const slot = this.require(id);
    if (slot.execution) {
      throw new SubagentError("SESSION_BUSY", `Subagent session ${id} is already running.`, {
        session: id,
      });
    }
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
      const resource = slot.resource.state === "cold" ? await this.open(host, slot) : slot.resource;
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

  /** Open the slot's session: a new one on its first run, or its saved conversation after a restart. */
  private async open(host: Host, slot: Slot): Promise<LiveResource> {
    const { spec } = slot.resource;
    const config = runtimeConfig(host, spec);
    const runtime = digest(config);
    if (spec.runtime !== undefined && spec.runtime !== runtime) throw runtimeChanged(spec.id);
    const manager = openSessionManager(host, spec);
    const parentTools = new ParentTools(host.parent, spec, manager);
    const session = await openSession(host, spec, config, manager, parentTools);
    const state = spec.runtime === undefined ? "pending" : "recorded";
    return {
      state,
      spec:
        state === "pending"
          ? { ...spec, file: session.sessionFile, runtime }
          : { ...spec, runtime },
      session,
      parentTools,
    };
  }
}

function sessionsShutDown(): Error {
  return new SubagentError("SESSIONS_SHUT_DOWN", "Subagent sessions were shut down.");
}

function runtimeChanged(id: string): Error {
  return new SubagentError(
    "SESSION_UNAVAILABLE",
    `Subagent session ${id} was created under settings that have changed since (built-in extensions or project trust); start a new session.`,
    { session: id },
  );
}

/**
 * What a subagent runtime is built from, besides its spec. Saved sessions keep a digest of its JSON, so any
 * change to its fields, their order or how a value is written refuses every saved session's continuation.
 */
interface RuntimeConfig {
  tools: string[];
  excludeTools: string[];
  disabledBuiltinExtensions: string[];
  projectTrusted: boolean;
}

/** Short enough to persist with every spec. */
function digest(config: RuntimeConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function runtimeConfig(host: Host, spec: SessionSpec): RuntimeConfig {
  return {
    // Pi keeps every MCP tool unless an allowlist entry starts with `mcp__`. This one names no tool, so
    // MCP tools that the subagent's own extensions register are allowed only when its tools allow them.
    tools: [...spec.tools, "mcp__"],
    excludeTools: [...OWN_TOOLS],
    disabledBuiltinExtensions: [
      ...(host.builtins.codemode ? [] : ["codemode"]),
      ...(host.builtins.toolSearch ? [] : ["tool-search"]),
    ],
    projectTrusted: isProjectTrusted(host, spec.cwd),
  };
}

/** Inherit the parent's decision for the same directory, including aliases. Elsewhere,
 * a saved decision overrides the resource-based default.
 */
function isProjectTrusted(host: Host, cwd: string): boolean {
  if (cwd === host.cwd) return host.projectTrusted;
  try {
    if (realpathSync.native(cwd) === realpathSync.native(host.cwd)) return host.projectTrusted;
  } catch (error) {
    // A restored session's directory can disappear. Pi still looks up trust by the unresolved path.
    if (
      !(
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
    ) {
      throw error;
    }
  }
  return new ProjectTrustStore(getAgentDir()).get(cwd) ?? !hasTrustRequiringProjectResources(cwd);
}

export function lostMemoryHistoryMessage({ id, file, runtime }: SessionSpec): string | undefined {
  if (!file && runtime !== undefined) {
    return `Subagent session ${id} cannot continue: its history lived only in memory. Omit the session field to start a new session.`;
  }
}

function checkColdSession(spec: SessionSpec): void {
  const historyError = lostMemoryHistoryMessage(spec);
  if (historyError)
    throw new SubagentError("SESSION_UNAVAILABLE", historyError, { session: spec.id });
  const { id, file } = spec;
  if (!file) return;
  let contents = "";
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    // A missing file has no matching session header.
  }
  const header = parseSessionEntries(contents).find(Boolean);
  if (header?.type === "session" && header.id === id) return;
  throw new SubagentError(
    "SESSION_UNAVAILABLE",
    `Subagent session ${id} cannot continue: its session file ${file} is missing or belongs to another session.`,
    { session: id },
  );
}

function openSessionManager(host: Host, spec: SessionSpec): SessionManager {
  checkColdSession(spec);
  if (spec.file) return SessionManager.open(spec.file);
  return host.parentSessionFile
    ? SessionManager.create(spec.cwd, host.parentSessionDir, {
        id: spec.id,
        parentSession: host.parentSessionFile,
      })
    : SessionManager.inMemory(spec.cwd, { id: spec.id });
}

async function openSession(
  host: Host,
  spec: SessionSpec,
  config: RuntimeConfig,
  sessionManager: SessionManager,
  parentTools: ParentTools,
): Promise<AgentSession> {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(spec.cwd, agentDir, {
    projectTrusted: config.projectTrusted,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: spec.cwd,
    agentDir,
    settingsManager,
    appendSystemPromptOverride: (base) => (spec.role === undefined ? base : [...base, spec.role]),
    // Pi's own built-ins, so settings like `-builtin:codemode` still apply; ones the parent lacks stay off.
    // Pi's MCP is not one: the parent's MCP tools come through `parentTools`.
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      {
        name: "tool-search",
        factory: createToolSearchExtension(),
        builtin: true,
        replaceable: true,
      },
      parentTools.extension,
    ],
    disabledBuiltinExtensions: config.disabledBuiltinExtensions,
    skillsOverride: (base) => ({
      ...base,
      skills: base.skills.filter((skill) => skill.name !== WORKFLOW_SKILL),
    }),
    extensionsOverride: (base) => ({
      ...base,
      extensions: base.extensions.filter(
        (extension) => !host.excludedExtensions.includes(extension.sourceInfo.path),
      ),
    }),
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: spec.cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager,
    ...(spec.model && { model: resolveModel(host.modelRegistry, spec.model) }),
    ...(spec.thinking && { thinkingLevel: spec.thinking }),
    tools: config.tools,
    excludeTools: config.excludeTools,
  });
  try {
    session.setSessionName(spec.name);
    await session.bindExtensions({});
  } catch (error) {
    // The setup failure is the one to report; a failure to close the half-built session must not replace it.
    await closeSession(session).catch(() => undefined);
    throw error;
  }
  return session;
}

/** Run the extensions' shutdown, then dispose; `dispose()` alone does not. */
async function closeSession(session: AgentSession): Promise<void> {
  const errors: string[] = [];
  const unsubscribe = session.extensionRunner.onError((error) =>
    errors.push(`${error.extensionPath}: ${error.error}`),
  );
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    unsubscribe();
    session.dispose();
  }
  if (errors.length > 0) throw new Error(`Subagent session shutdown failed: ${errors.join("; ")}`);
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

/** The end of a tool result's text, cut at code points. */
function outputTail(result: AgentToolResult<unknown>): string {
  const chars = [...contentText(result.content)];
  return chars.slice(-PROGRESS_OUTPUT_CHARS).join("");
}

function textOf(message: AssistantMessage): string {
  return contentText(message.content).trim();
}

/** The run's output is its last non-empty text; a final message with only tool calls keeps the earlier one. */
function recordAssistant(run: RunRecord, message: AssistantMessage): void {
  run.usage.turns++;
  if (message.usage) addUsage(run.usage, message.usage);
  run.model = `${message.provider}/${message.model}`;
  run.output = textOf(message) || run.output;
  for (const part of message.content) {
    if (part.type === "text" && part.text.trim()) run.items.push({ type: "text", text: part.text });
    else if (part.type === "toolCall") {
      run.items.push({ type: "toolCall", id: part.id, name: part.name, args: part.arguments });
    }
  }
}
