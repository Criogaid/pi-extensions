// Own the session-only Persistent toggle, provider stream subscription and footer timer.
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderStreamEvent,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { hasPersistentDeclaration, persistentProtocol } from "./capability.ts";
import type { CodexCheckpointDetails } from "./checkpoint.ts";
import { selectedEffort } from "./effort-updates.ts";
import { createPersistentFooter } from "./render/persistent-footer.ts";
import { createClockTools } from "./persistent-clock.ts";
import { BUDGET_HOURS, REFRESH_HOURS } from "../core/persistent-instructions.ts";
import {
  PERSISTENT_MODEL,
  captureOutput,
  responseAnchor,
  type ClockTool,
  type CodexRecord,
  type CodexSample,
  type PersistentHistory,
  type PersistentRequest,
} from "./persistent.ts";
import { isObject, isObjectArray, type JsonObject } from "./protocol.ts";

const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const HOUR_MS = MINUTES_PER_HOUR * MINUTE_MS;
const TASK_BUDGET_MS = BUDGET_HOURS * HOUR_MS;
const RENEW_AFTER_MS = REFRESH_HOURS * HOUR_MS;

function supportsPersistent(model: Model<Api> | undefined): model is Model<Api> {
  return (
    model?.api === "openai-responses" &&
    (model.id === PERSISTENT_MODEL || hasPersistentDeclaration(model))
  );
}

export function registerPersistentCommand(pi: ExtensionAPI) {
  let active: PersistentSession | undefined;
  let clocks: ClockTool[] | undefined;

  // Pi snapshots executable tools before the adapter builds its first payload.
  function activateClocks(): ClockTool[] {
    if (!clocks) {
      const existing = new Set(pi.getAllTools().map((tool) => tool.name));
      clocks = createClockTools(pi).filter((tool) => !existing.has(tool.name));
      for (const tool of clocks) pi.registerTool(tool);
    }
    const tools = pi.getActiveTools();
    pi.setActiveTools([...tools, ...clocks.map((tool) => tool.name)]);
    const enabled = pi.getActiveTools();
    return clocks.filter((tool) => enabled.includes(tool.name));
  }

  function deactivateClocks() {
    const owned = clocks;
    if (!owned?.length) return;
    const tools = pi.getActiveTools();
    const remaining = tools.filter((name) => !owned.some((tool) => tool.name === name));
    if (tools.length !== remaining.length) pi.setActiveTools(remaining);
  }

  function reset() {
    active?.dispose();
    active = undefined;
    deactivateClocks();
  }

  pi.registerCommand("persistent", {
    description: `Toggle persistent reasoning in this session for ${PERSISTENT_MODEL} or a model with compat.persistentReasoning`,
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify(
          "Use /persistent without arguments to toggle persistent reasoning.",
          "warning",
        );
        return;
      }
      if (active?.enabled) {
        if (active.keepHistoryOnDisable()) deactivateClocks();
        else reset();
        ctx.ui.notify("Persistent reasoning off. Future requests use Pi's thinking level.", "info");
        return;
      }
      if (!supportsPersistent(ctx.model)) {
        ctx.ui.notify(
          `Persistent reasoning requires ${PERSISTENT_MODEL} or a model with compat.persistentReasoning on openai-responses.`,
          "warning",
        );
        return;
      }
      const protocol = persistentProtocol(ctx.model);
      if (!protocol) {
        ctx.ui.notify(
          'Invalid compat.persistentReasoning. Set protocol to "responses" or "codex".',
          "warning",
        );
        return;
      }
      if (active && protocol === "codex" && active.matches(ctx.model, ctx))
        active.enable(activateClocks());
      else {
        reset();
        active = new PersistentSession(
          pi,
          ctx,
          ctx.model,
          protocol === "codex" ? { protocol, clocks: activateClocks() } : { protocol },
        );
      }
      ctx.ui.notify(
        "Persistent reasoning on for this session. Extended tasks can use more tokens.",
        "info",
      );
    },
  });

  return {
    reset,
    get current() {
      return active;
    },
    isOwnedClockTool(tool: ToolInfo): boolean {
      return (
        clocks?.some((owned) => owned.name === tool.name && owned.parameters === tool.parameters) ??
        false
      );
    },
    forRequest(ctx: ExtensionContext) {
      return active?.matches(ctx.model, ctx) ? active : undefined;
    },
    afterCompaction(details: CodexCheckpointDetails | undefined, ctx: ExtensionContext) {
      if (!active) return;
      if (!active.enabled && details?.version === 1) {
        reset();
        return;
      }
      if (active.retainDeadline(details, ctx)) return;
      const notify = active.enabled;
      reset();
      if (notify) {
        ctx.ui.notify(
          "Persistent reasoning off. Text compaction dropped this task's deadline. Continuing with Pi's thinking level.",
          "warning",
        );
      }
    },
    afterTree(ctx: ExtensionContext) {
      if (!active) return;
      if (!active.reconcileBranch(ctx)) {
        const notify = active.enabled;
        reset();
        if (notify) {
          ctx.ui.notify(
            "Persistent reasoning off. Switching branches dropped this task's deadline. Continuing with Pi's thinking level.",
            "warning",
          );
        }
      }
    },
    select(model: Model<Api>, ctx: ExtensionContext) {
      if (!active || active.matches(model, ctx)) return;
      const notify = active.enabled;
      reset();
      if (notify)
        ctx.ui.notify("Persistent reasoning off because the model or provider changed.", "info");
    },
  };
}

type PersistentRoute =
  | { readonly protocol: "responses" }
  | { readonly protocol: "codex"; readonly clocks: readonly ClockTool[] };

class PersistentSession {
  private readonly sessionId: string;
  private readonly unsubscribe: () => void;
  private readonly outputs = new Map<string, readonly JsonObject[]>();
  private readonly streamedOutputs = new Map<string, (JsonObject | undefined)[]>();
  private streamId?: string;
  private history: PersistentHistory[number][] = [];
  private timer?: NodeJS.Timeout;
  private deadline?: number;
  private deadlineResponseId?: string;
  private warnedMissingDeadline = false;
  private footer?: ReturnType<typeof createPersistentFooter>;
  private readonly records = new Map<string, CodexRecord>();
  private turn = Symbol();
  private sample?: CodexSample;
  requesting = false;

  private readonly ctx: ExtensionContext;
  private readonly model: Model<Api>;
  private route: PersistentRoute;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, model: Model<Api>, route: PersistentRoute) {
    this.ctx = ctx;
    this.model = model;
    this.route = route;
    this.sessionId = ctx.sessionManager.getSessionId();
    this.unsubscribe = pi.on("provider_stream_event", (event) => this.observe(event));
    this.showFooter();
  }

  get enabled(): boolean {
    return this.footer !== undefined;
  }

  enable(clocks: readonly ClockTool[]): void {
    this.route = { protocol: "codex", clocks };
    this.showFooter();
  }

  private showFooter(): void {
    this.footer = createPersistentFooter(this.ctx);
    this.footer.set("Persistent");
  }

  keepHistoryOnDisable(): boolean {
    if (this.route.protocol !== "codex" || !this.records.size) return false;
    clearTimeout(this.timer);
    this.footer?.dispose();
    this.footer = undefined;
    this.deadline = undefined;
    return true;
  }

  matches(model: Model<Api> | undefined, ctx: ExtensionContext): boolean {
    return (
      supportsPersistent(model) &&
      model.id === this.model.id &&
      model.provider === this.model.provider &&
      model.baseUrl === this.model.baseUrl &&
      ctx.sessionManager.getSessionId() === this.sessionId
    );
  }

  beginRequest(): void {
    this.requesting = true;
    this.outputs.clear();
    this.streamedOutputs.clear();
    this.streamId = undefined;
    this.sample = undefined;
  }

  request(payload: unknown): PersistentRequest | undefined {
    if (!this.requesting) return;
    if (this.route.protocol === "responses")
      return { protocol: "responses", modelId: this.model.id, history: this.history };
    if (!this.enabled) this.sample ??= { mode: "off", effort: selectedEffort(payload) };
    if (!this.sample) {
      // Refresh the model-visible budget only when sampling again. A long wait
      // consumes one interval, regardless of how many intervals it spanned.
      const time = Date.now();
      const deadline =
        this.deadline === undefined || time - (this.deadline - TASK_BUDGET_MS) >= RENEW_AFTER_MS
          ? time + TASK_BUDGET_MS
          : this.deadline;
      this.setDeadline(deadline);
      this.sample = { mode: "on", turn: this.turn, time, deadline, clocks: this.route.clocks };
    }
    return {
      protocol: "codex",
      modelId: this.model.id,
      history: this.records,
      sample: this.sample,
    };
  }

  compactionRequest(): PersistentRequest {
    if (this.route.protocol === "codex")
      return { protocol: "codex", modelId: this.model.id, history: new Map(this.records) };
    return { protocol: "responses", modelId: this.model.id, history: this.history.slice() };
  }

  private retainedResponseIds(ctx: ExtensionContext): Set<string> {
    const retained = new Set<string>();
    for (const message of ctx.sessionManager.buildSessionProjection().messages) {
      if (message.role === "assistant" && message.responseId) retained.add(message.responseId);
    }
    return retained;
  }

  private pruneHistory(retained: ReadonlySet<string>): void {
    if (this.route.protocol === "codex") {
      for (const [key, record] of this.records)
        if (!retained.has(record.responseId)) this.records.delete(key);
      return;
    }
    this.history = this.history.filter((group) => retained.has(group.responseId));
  }

  retainDeadline(details: CodexCheckpointDetails | undefined, ctx: ExtensionContext): boolean {
    // A V2 base covers every submitted item. A text layer only covers the dropped
    // plaintext, so a deadline must survive in its retained tail or opaque base.
    if (details?.version === 1) {
      this.records.clear();
      this.history = [];
      this.deadlineResponseId = undefined;
      return true;
    }
    const retained = this.retainedResponseIds(ctx);
    this.pruneHistory(retained);
    if (!this.enabled) return this.hasActiveCodexRecord();
    if (this.route.protocol === "codex") return true;
    if (this.deadline === undefined) return true;
    return this.deadlineResponseId ? retained.has(this.deadlineResponseId) : details?.version === 2;
  }

  reconcileBranch(ctx: ExtensionContext): boolean {
    const retained = this.retainedResponseIds(ctx);
    this.pruneHistory(retained);
    if (!this.enabled) return this.hasActiveCodexRecord();
    if (this.route.protocol !== "responses" || this.deadline === undefined) return true;
    return this.deadlineResponseId !== undefined && retained.has(this.deadlineResponseId);
  }

  private hasActiveCodexRecord(): boolean {
    for (const { sample } of this.records.values()) if (sample.mode === "on") return true;
    return false;
  }

  private observe({ provider, api, model, data }: ProviderStreamEvent): void {
    if (
      !this.requesting ||
      provider !== this.model.provider ||
      api !== this.model.api ||
      model !== this.model.id ||
      !isObject(data)
    )
      return;
    if (
      data.type === "response.created" &&
      isObject(data.response) &&
      typeof data.response.id === "string"
    ) {
      this.streamId = data.response.id;
    }
    // Providers may omit response.output from the terminal event; collect completed items as a fallback.
    if (data.type === "response.output_item.done" && this.streamId && isObject(data.item)) {
      let items = this.streamedOutputs.get(this.streamId);
      if (!items) {
        items = [];
        this.streamedOutputs.set(this.streamId, items);
      }
      if (
        typeof data.output_index === "number" &&
        Number.isInteger(data.output_index) &&
        data.output_index >= 0
      ) {
        items[data.output_index] = data.item;
      } else {
        items.push(data.item);
      }
    }
    if (
      this.route.protocol === "responses" &&
      (data.type === "response.output_item.added" || data.type === "response.output_item.done") &&
      isObject(data.item)
    ) {
      this.observeDeadline(data.item);
    }
    // A max_output_tokens stop can still lead to a tool result and a continuation.
    if (
      (data.type !== "response.completed" &&
        data.type !== "response.done" &&
        data.type !== "response.incomplete") ||
      !isObject(data.response)
    )
      return;
    const { id, output } = data.response;
    if (typeof id !== "string") return;
    if (isObjectArray(output) && output.length) {
      this.outputs.set(id, output);
      return;
    }
    const streamed = this.streamedOutputs
      .get(id)
      ?.filter((item): item is JsonObject => item !== undefined);
    if (streamed?.length) this.outputs.set(id, streamed);
    else if (this.route.protocol === "responses" && isObjectArray(output))
      this.outputs.set(id, output);
  }

  endRequest(message: AssistantMessage): void {
    this.requesting = false;
    // Cache warmers share the provider hooks. Only Pi's own completed assistant owns the output.
    const { responseId } = message;
    const output = responseId
      ? (this.outputs.get(responseId) ??
        this.streamedOutputs
          .get(responseId)
          ?.filter((item): item is JsonObject => item !== undefined))
      : undefined;
    this.outputs.clear();
    this.streamedOutputs.clear();
    if (
      !responseId ||
      !output ||
      message.stopReason === "aborted" ||
      message.stopReason === "error"
    )
      return;
    if (this.route.protocol === "codex") {
      const key = output.map(responseAnchor).find((anchor) => anchor !== undefined);
      if (key && this.sample) this.records.set(key, { responseId, sample: this.sample });
      return;
    }
    for (const item of output) {
      if (item.type !== "reasoning_deadline") continue;
      this.observeDeadline(item);
      this.deadlineResponseId = responseId;
    }
    if (this.deadline === undefined && !this.warnedMissingDeadline) {
      this.warnedMissingDeadline = true;
      this.ctx.ui.notify(
        "The provider did not report a Persistent deadline. Check that it supports persistent reasoning.",
        "warning",
      );
    }
    const group = captureOutput(responseId, output);
    if (group) this.history.push(group);
  }

  private observeDeadline(item: JsonObject): void {
    if (item.type !== "reasoning_deadline" || typeof item.deadline !== "string") return;
    this.setDeadline(Date.parse(item.deadline));
  }

  private setDeadline(deadline: number): void {
    if (!Number.isFinite(deadline) || deadline === this.deadline) return;
    clearTimeout(this.timer);
    this.deadline = deadline;
    const render = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.footer?.set("Persistent · deadline reached");
        return;
      }
      const minutes = Math.ceil(remaining / MINUTE_MS);
      const hours = Math.floor(minutes / MINUTES_PER_HOUR);
      this.footer?.set(`Persistent · ${hours}h ${minutes % MINUTES_PER_HOUR}m remaining`);
      this.timer = setTimeout(render, remaining % MINUTE_MS || MINUTE_MS);
      this.timer.unref();
    };
    render();
  }

  settle(): void {
    this.requesting = false;
    this.outputs.clear();
    this.streamedOutputs.clear();
    clearTimeout(this.timer);
    this.deadline = undefined;
    this.deadlineResponseId = undefined;
    this.turn = Symbol();
    this.sample = undefined;
    this.footer?.set("Persistent");
  }

  dispose(): void {
    this.unsubscribe();
    clearTimeout(this.timer);
    this.footer?.dispose();
  }
}
