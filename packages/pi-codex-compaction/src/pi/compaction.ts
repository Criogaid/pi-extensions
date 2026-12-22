import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Tool } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionEntry,
  type SessionProjection,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { escapeControls, sanitizeInline } from "../generated/terminal-text.ts";
import { prepareRetention, userItemOrigins } from "./retention-input.ts";
import { buildReplacementHistory } from "./retention.ts";
import {
  capableModel,
  sameBackend,
  sameProvider,
  type CapableModel,
  type ProviderIdentity,
} from "./capability.ts";
import {
  type CheckpointResolution,
  type CodexCheckpointDetails,
  checkpointMarker,
  checkpointHistory,
  createCheckpointDetails,
  createLayeredCheckpointDetails,
  fallbackSummary,
  fingerprintMessage,
  keptMessages,
  projectCheckpointRequest,
  prepareCheckpointLayer,
  resolveLatestCheckpoint,
} from "./checkpoint.ts";
import type { ReasoningMode } from "./effort-updates.ts";
import {
  hasCheckpointMarker,
  type JsonObject,
  type REMOTE_COMPACTION_PROTOCOL,
  rewriteCheckpointMarker,
  withoutInputImages,
} from "./protocol.ts";
import { requestRemoteCompaction, RemoteCompactionTransientError } from "./remote.ts";
import { compactionRetryLimit } from "./remote-retry.ts";
import { requestFallbackCompaction, type FallbackCompactionRequest } from "./fallback.ts";
import type { CompactionConfiguration } from "./fallback-settings.ts";
import {
  compactionRequest,
  type ProviderRequestInputs,
  type RequestSnapshots,
} from "./request-snapshot.ts";
import type { TurnStateSlot } from "./turn-state.ts";

export const STATUS_KEY = "codex-compaction";
export const COMPLETION_ENTRY_TYPE = "pi-codex-compaction-completed";
export const INCOMPATIBLE_BACKEND_WARNING =
  "The active Codex checkpoint cannot replay on this provider backend; only its fallback marker and retained recent messages remain available.";
const OPAQUE_HISTORY_DROPPED_WARNING =
  "A text summary cannot read the encrypted history of the last V2 compaction, so this compaction drops it. To get it back, use /tree to return to a message before this compaction.";

export interface CompletionEntryData {
  message: string;
  protocol: typeof REMOTE_COMPACTION_PROTOCOL;
  checkpointId: string;
}

export function activeCheckpoint(ctx: ExtensionContext): CodexCheckpointDetails | undefined {
  const checkpoint = resolveLatestCheckpoint(ctx.sessionManager.getBranch());
  return checkpoint.state === "parsed" ? checkpoint.details : undefined;
}

export async function compatibleIdentity(
  details: CodexCheckpointDetails,
  ctx: ExtensionContext,
  model = ctx.model,
): Promise<CapableModel | undefined> {
  if (!model || !sameProvider(details, model)) return undefined;
  // Resolve only endpoint identity here; Pi still owns authorization and request dispatch.
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) return undefined;
  const supported = capableModel(model, auth.baseUrl);
  return supported && sameBackend(details, supported.identity) ? supported : undefined;
}

function activeTools(pi: ExtensionAPI, exclude: (tool: ToolInfo) => boolean): Tool[] {
  const enabled = new Set(pi.getActiveTools());
  return pi
    .getAllTools()
    .filter((tool) => enabled.has(tool.name) && !exclude(tool))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
}

export function providerRequestInputs(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): ProviderRequestInputs {
  return {
    systemPrompt: ctx.getSystemPrompt(),
    thinkingLevel: pi.getThinkingLevel(),
    settings: pi.getSettings(),
    activeTools: pi.getActiveTools(),
    tools: pi.getAllTools(),
  };
}

function projectBranch(branch: SessionEntry[]): SessionProjection {
  return buildSessionProjection(branch, branch.at(-1)?.id ?? null);
}

export function canonicalMessages(branch: SessionEntry[]): AgentMessage[] {
  return projectBranch(branch).messages;
}

interface BranchSource {
  readonly length: number;
  readonly leafId: string | undefined;
  readonly projection: SessionProjection;
  readonly fingerprints: readonly string[];
}

function captureBranchSource(branch: SessionEntry[]): BranchSource {
  const projection = projectBranch(branch);
  return {
    length: branch.length,
    leafId: branch.at(-1)?.id,
    projection,
    fingerprints: convertToLlm(projection.messages).map(fingerprintMessage),
  };
}

function validateUnchangedBranch(
  branch: SessionEntry[],
  source: BranchSource,
): SessionProjection | undefined {
  if (branch.length < source.length) return undefined;
  // Append-only branch IDs establish ancestry. A new compaction may have the same summary but different details.
  if (source.length > 0 && branch[source.length - 1]?.id !== source.leafId) return undefined;
  if (branch.slice(source.length).some((entry) => entry.type === "compaction")) return undefined;
  const projection = projectBranch(branch);
  const visible = convertToLlm(projection.messages);
  return visible.length === source.fingerprints.length &&
    visible.every((message, index) => fingerprintMessage(message) === source.fingerprints[index])
    ? projection
    : undefined;
}

function projectCompactionMessages(
  messages: AgentMessage[],
  identity: ProviderIdentity,
  prior: CodexCheckpointDetails | undefined,
): AgentMessage[] {
  if (!prior) return messages;
  if (!sameProvider(prior, identity)) {
    throw new Error("The active opaque checkpoint belongs to a different provider backend");
  }
  const projected = projectCheckpointRequest(messages, prior);
  if (!projected) throw new Error("The previous opaque checkpoint could not be projected safely");
  return projected;
}

export async function replayCheckpoint(
  payload: unknown,
  ctx: ExtensionContext,
  blockImages: boolean,
): Promise<JsonObject | undefined> {
  const checkpoint = activeCheckpoint(ctx);
  if (!checkpoint) return undefined;
  const marker = checkpointMarker(checkpoint.checkpointId);
  if (!hasCheckpointMarker(payload, marker)) return undefined;
  if (!(await compatibleIdentity(checkpoint, ctx))) {
    throw new Error(
      "The active opaque checkpoint no longer matches the resolved provider endpoint",
    );
  }
  const history = checkpointHistory(checkpoint);
  return rewriteCheckpointMarker(
    payload,
    marker,
    blockImages ? withoutInputImages(history) : history,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function displayError(error: unknown): string {
  return escapeControls(errorMessage(error));
}

class ConfiguredSummaryModelError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ConfiguredSummaryModelError";
  }
}

interface CompactionRun {
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly reasoningMode: ReasoningMode;
  owned(): boolean;
  setStatus(message: string): void;
  summarize(
    input: Pick<FallbackCompactionRequest, "preparation" | "defaultModel">,
    remoteError: unknown,
  ): ReturnType<typeof requestFallbackCompaction>;
}

function notifyStopped(
  ctx: ExtensionContext,
  run: CompactionRun,
  error: unknown,
  fallbackHeadline = "Compaction stopped; previous history was preserved.",
) {
  if (run.owned() && ctx.hasUI) {
    const headline =
      error instanceof ConfiguredSummaryModelError
        ? "Configured summary model failed; compaction stopped."
        : fallbackHeadline;
    ctx.ui.notify(`${headline} ${displayError(error)}`, "error");
  }
  // Returning undefined would make Pi send the same context to the active chat model.
  return { cancel: true };
}

export function createCompactionRun(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  configuration: CompactionConfiguration,
  context: {
    readonly sessionId: string;
    readonly reasoningMode: ReasoningMode;
    readonly owned: () => boolean;
    readonly ownsStatus: () => boolean;
  },
): CompactionRun {
  const { sessionId, reasoningMode, owned, ownsStatus } = context;
  const { signal } = event;
  const setStatus = (message: string) => {
    if (ownsStatus()) ctx.ui.setStatus(STATUS_KEY, message);
  };
  return {
    sessionId,
    signal,
    reasoningMode,
    owned,
    setStatus,
    async summarize(input, remoteError) {
      // Validate lazily so unused malformed fallback settings never fail a remote compaction run.
      let summaryModel: CompactionConfiguration["summaryModel"];
      try {
        summaryModel = configuration.summaryModel;
      } catch (error) {
        throw new ConfiguredSummaryModelError(error);
      }
      let announced = false;
      try {
        return await requestFallbackCompaction({
          ...input,
          summaryModel,
          modelRegistry: ctx.modelRegistry,
          settings: pi.getSettings(),
          customInstructions: event.customInstructions,
          signal,
          sessionId,
          onPrepared: ({ model, thinkingLevel }) => {
            if (!owned()) throw new Error("Compaction session changed");
            if (announced) return;
            announced = true;
            setStatus("Pi fallback compaction...");
            if (!ctx.hasUI) return;
            if (remoteError !== undefined) {
              const target = summaryModel ? "the configured summary model" : "Pi compaction";
              ctx.ui.notify(
                `Codex remote compaction failed; using ${target}. ${displayError(remoteError)}`,
                "warning",
              );
            }
            ctx.ui.notify(
              sanitizeInline(
                `Using Pi text compaction with ${model.provider}/${model.id} (${thinkingLevel}).`,
              ),
              "info",
            );
          },
        });
      } catch (error) {
        throw summaryModel && owned() ? new ConfiguredSummaryModelError(error) : error;
      }
    },
  };
}

export async function compactFallback(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  remoteError: unknown,
) {
  try {
    if (!run.owned()) return { cancel: true };
    // Native prepareCompaction reads entry.summary (the recovery placeholder). Updating event.preparation
    // lets Pi's native compaction keep its starting model and before_provider_headers hook while carrying
    // a v2 layer's plain text forward for both native and configured-model summaries.
    const checkpoint =
      remoteError === undefined ? resolveLatestCheckpoint(event.branchEntries) : undefined;
    if (checkpoint?.state === "parsed") {
      if (checkpoint.details.version === 2)
        event.preparation.previousSummary = checkpoint.details.textSummary;
      if (ctx.hasUI) ctx.ui.notify(OPAQUE_HISTORY_DROPPED_WARNING, "warning");
    }
    const result = await run.summarize({ preparation: event.preparation }, remoteError);
    if (!run.owned()) return { cancel: true };
    if (!result && remoteError !== undefined && ctx.hasUI) {
      ctx.ui.notify(
        `Codex remote compaction failed; using Pi compaction. ${displayError(remoteError)}`,
        "warning",
      );
    }
    return result;
  } catch (error) {
    return notifyStopped(ctx, run, error, "Compaction stopped.");
  }
}

async function recoverLayeredCheckpoint(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  remoteError: RemoteCompactionTransientError,
  prior: CodexCheckpointDetails,
  selection: NonNullable<FallbackCompactionRequest["defaultModel"]>,
  source: BranchSource,
) {
  if (!run.owned()) return { cancel: true };
  const { firstKeptEntryId } = event.preparation;
  const messagesToSummarize = prepareCheckpointLayer(source.projection, firstKeptEntryId, prior);
  if (convertToLlm(messagesToSummarize).length === 0) {
    throw new Error(
      `No messages after the active checkpoint need summarization (${errorMessage(remoteError)})`,
      {
        cause: remoteError,
      },
    );
  }
  const result = await run.summarize(
    {
      defaultModel: selection,
      preparation: {
        ...event.preparation,
        messagesToSummarize,
        turnPrefixMessages: [],
        isSplitTurn: false,
        previousSummary: prior.textSummary,
        // Do not leak old file operations through Pi's appended file list.
        fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
      },
    },
    remoteError,
  );
  if (!run.owned()) return { cancel: true };
  if (!result) throw new Error("Layered compaction did not produce a summary");
  if (!(await compatibleIdentity(prior, ctx, selection.model))) {
    throw new Error("The opaque checkpoint backend changed during layered compaction");
  }
  if (!run.owned()) return { cancel: true };
  // Revalidate branch ancestry and model-visible messages after the asynchronous summary request.
  const projection = validateUnchangedBranch(ctx.sessionManager.getBranch(), source);
  if (!projection) {
    throw new Error("The layered compaction source changed");
  }
  const details = createLayeredCheckpointDetails(
    prior,
    keptMessages(projection, firstKeptEntryId),
    result.compaction.summary,
  );
  return {
    compaction: { ...result.compaction, summary: fallbackSummary(details.checkpointId), details },
  };
}

async function recoverAfterRemoteFailure(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  supported: CapableModel,
  reasoning: ReturnType<ExtensionAPI["getThinkingLevel"]>,
  checkpoint: CheckpointResolution | undefined,
  source: BranchSource | undefined,
  error: unknown,
) {
  if (!run.owned()) return { cancel: true };
  // A failure during checkpoint resolution cannot establish that native fallback is safe.
  if (checkpoint?.state === "none") return compactFallback(event, ctx, run, error);
  if (
    checkpoint?.state !== "parsed" ||
    !source ||
    !(error instanceof RemoteCompactionTransientError) ||
    !(await compatibleIdentity(checkpoint.details, ctx, supported.model))
  ) {
    return notifyStopped(
      ctx,
      run,
      new Error(
        `The failed remote request is not eligible for safe layered recovery (${errorMessage(error)})`,
        { cause: error },
      ),
    );
  }
  try {
    return await recoverLayeredCheckpoint(
      event,
      ctx,
      run,
      error,
      checkpoint.details,
      {
        model: supported.model,
        thinkingLevel: reasoning,
      },
      source,
    );
  } catch (failure) {
    return notifyStopped(ctx, run, failure);
  }
}

export async function compactRemotely(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  supported: CapableModel,
  snapshots: RequestSnapshots,
  turnState: TurnStateSlot,
  isHiddenTool: (tool: ToolInfo) => boolean,
) {
  const { sessionId, signal } = run;
  const reasoning = pi.getThinkingLevel();
  const settings = pi.getSettings();
  let checkpoint: CheckpointResolution | undefined;
  let source: BranchSource | undefined;
  let announced = false;
  run.setStatus("Codex remote compaction...");
  try {
    if (!run.owned()) return { cancel: true };
    checkpoint = resolveLatestCheckpoint(event.branchEntries);
    if (checkpoint.state === "invalid") {
      throw new Error("The previous checkpoint format is invalid or unsupported");
    }
    source = captureBranchSource(event.branchEntries);
    if (event.customInstructions?.trim() && ctx.hasUI) {
      ctx.ui.notify(
        "Codex Remote Compaction V2 does not accept custom instructions; they are ignored.",
        "warning",
      );
    }
    const prior = checkpoint.state === "parsed" ? checkpoint.details : undefined;
    const currentMessages = projectCompactionMessages(
      source.projection.messages,
      supported.identity,
      prior,
    );
    const request = compactionRequest(
      snapshots,
      sessionId,
      supported,
      currentMessages,
      providerRequestInputs(pi, ctx),
      {
        blockImages: settings.images?.blockImages ?? false,
        tools: () => activeTools(pi, isHiddenTool),
      },
    );
    const connection = SettingsManager.inMemory({
      transport: settings.transport,
      websocketConnectTimeoutMs: settings.websocketConnectTimeoutMs,
    });
    const response = await requestRemoteCompaction({
      modelRegistry: ctx.modelRegistry,
      model: supported.model,
      context: request.context,
      userItemOrigins: userItemOrigins(request.messages),
      providerRequest: request.providerRequest,
      turnState,
      reasoning,
      sessionId,
      transport: connection.getTransport(),
      websocketConnectTimeoutMs: connection.getWebSocketConnectTimeoutMs(),
      thinkingBudgets: settings.thinkingBudgets,
      blockImages: settings.images?.blockImages ?? false,
      reasoningMode: run.reasoningMode,
      maxRetries: compactionRetryLimit(event, settings.retry?.provider?.maxRetries),
      maxRetryDelayMs: settings.retry?.provider?.maxRetryDelayMs,
      signal,
      onPrepared: () => {
        if (!run.owned()) throw new Error("Compaction session changed");
        // Each V2 attempt prepares the payload again; announce the compaction once.
        if (announced) return;
        announced = true;
        if (ctx.hasUI)
          ctx.ui.notify(
            sanitizeInline(
              `Starting Codex Remote Compaction V2 for ${supported.identity.provider}/${supported.identity.modelId}.`,
            ),
            "info",
          );
      },
      priorCheckpoint: prior
        ? {
            identity: prior,
            marker: checkpointMarker(prior.checkpointId),
            replacementHistory: checkpointHistory(prior),
            contextualFrom: prior.replacementHistory.length,
          }
        : undefined,
    });
    if (!run.owned()) return { cancel: true };
    const projection = validateUnchangedBranch(ctx.sessionManager.getBranch(), source);
    if (!projection) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          "Session history changed during V2 compaction; compaction cancelled and current history preserved.",
          "warning",
        );
      }
      return { cancel: true };
    }
    const retention = prepareRetention(response.promptInput, signal, response);
    const replacementHistory = buildReplacementHistory(retention, response.item);
    const details = createCheckpointDetails({
      identity: response.identity,
      replacementHistory,
      keptMessages: keptMessages(projection, event.preparation.firstKeptEntryId),
    });
    return {
      compaction: {
        summary: fallbackSummary(details.checkpointId),
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: response.usage,
        details,
      },
    };
  } catch (error) {
    return recoverAfterRemoteFailure(
      event,
      ctx,
      run,
      supported,
      reasoning,
      checkpoint,
      source,
      error,
    );
  }
}
