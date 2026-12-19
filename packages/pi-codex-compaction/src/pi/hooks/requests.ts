import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { capableModel } from "../capability.ts";
import { projectCheckpointTranscript, restoreSystemUpdates } from "../checkpoint.ts";
import { applyRequestReasoning, selectReasoningMode } from "../effort-updates.ts";
import { hideClockTools } from "../persistent-clock.ts";
import { applyCompactionHeaders } from "../remote.ts";

import {
  activeCheckpoint,
  compatibleIdentity,
  providerRequestInputs,
  canonicalMessages,
  replayCheckpoint,
  displayError,
} from "../compaction.ts";
import type { CompactionRuntime } from "../runtime.ts";

/** Tracks each turn and provider request, replays checkpoints and applies reasoning updates. */
export function registerRequestHooks(pi: ExtensionAPI, runtime: CompactionRuntime): void {
  pi.on("before_agent_start", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    runtime.snapshots.recordRunStart(sessionId, event.systemPromptOptions);
    runtime.turnState.startTurn(sessionId, capableModel(ctx.model));
  });

  pi.on("agent_start", (_event, ctx) => {
    runtime.turnState.ensureTurn(ctx.sessionManager.getSessionId(), capableModel(ctx.model));
  });

  pi.on("before_provider_headers", async (event, ctx) => {
    const target = capableModel(ctx.model);
    const { transport } = pi.getSettings();
    // Pi's built-in Responses adapter ignores transport and always uses HTTP.
    // Only an extension-supplied stream can open a socket for this API.
    if (target?.transport === "provider" && transport !== "sse") {
      const { provider, api } = target.model;
      const registered = ctx.modelRegistry.getRegisteredProviderConfig(provider);
      const custom =
        (registered?.api === api && registered.streamSimple) ||
        ctx.modelRegistry.getRegisteredNativeProvider(provider);
      if (custom && (await runtime.currentSwitches(ctx)).remoteCompactionEnabled)
        applyCompactionHeaders(event.headers, target.model.headers);
    }
    runtime.turnState.applyToHeaders(
      ctx.sessionManager.getSessionId(),
      target,
      transport,
      event.headers,
    );
  });

  pi.on("after_provider_response", (event) => {
    runtime.turnState.observeResponse(event.status, event.headers);
  });

  // A streaming cache refresh reuses the real request's callbacks and could start another 24-hour task.
  pi.on("cache_warming_decision", () => {
    if (runtime.persistent.current?.enabled && runtime.persistent.current.requesting)
      return { action: "stop" };
  });

  pi.on("context", (_event, ctx) => {
    runtime.persistent.forRequest(ctx)?.beginRequest();
    runtime.turnState.beginRequest(ctx.sessionManager.getSessionId(), capableModel(ctx.model));
    runtime.snapshots.recordContext(
      ctx.sessionManager.getSessionId(),
      capableModel(ctx.model),
      () => canonicalMessages(ctx.sessionManager.getBranch()),
    );
  });

  // Pi runs every extension's `context` handlers first, so none of them sees the marker and load order cannot
  // change the projection. Later `context_with_system` handlers still see and can change it.
  pi.on("context_with_system", async (event, ctx) => {
    let messages: AgentMessage[] | undefined;
    let canonical: AgentMessage[] | undefined;
    const getCanonical = () => (canonical ??= canonicalMessages(ctx.sessionManager.getBranch()));
    const target = capableModel(ctx.model);
    const compat = target?.model.compat;
    const request =
      compat &&
      "supportsMidConvoSystemMessages" in compat &&
      compat.supportsMidConvoSystemMessages &&
      event.messages.some((message) => message.role === "custom")
        ? restoreSystemUpdates(event.messages, getCanonical())
        : event.messages;
    const checkpoint = activeCheckpoint(ctx);
    if (checkpoint && (await compatibleIdentity(checkpoint, ctx))) {
      messages = projectCheckpointTranscript(request, getCanonical(), checkpoint);
      if (!messages) {
        runtime.snapshots.discardSnapshots();
        runtime.warnOnce(
          ctx,
          `${checkpoint.checkpointId}:projection`,
          "The active Codex checkpoint no longer matches this request's retained messages, so its opaque history is not replayed.",
        );
      }
    }
    const transcript = messages ?? request;
    runtime.snapshots.recordProjectedRequest(
      ctx.sessionManager.getSessionId(),
      target,
      getCanonical,
      () => activeCheckpoint(ctx),
      transcript,
      messages !== undefined,
    );
    const projected = hideClockTools(transcript, () => pi.getAllTools());
    return projected === event.messages ? undefined : { messages: projected };
  });

  pi.on("before_provider_request", async (event, ctx) => {
    let replay: "applied" | "skipped" | "failed" = "failed";
    try {
      const active = runtime.currentSwitches(ctx);
      const payload = await replayCheckpoint(
        event.payload,
        ctx,
        pi.getSettings().images?.blockImages ?? false,
      );
      replay = payload === undefined ? "skipped" : "applied";
      // Apply the same reasoning policy to the expanded chat and V2 histories.
      const timedRequest = runtime.persistent.current?.request(event.payload);
      const mode = selectReasoningMode(timedRequest, (await active).reasoningEffortUpdatesEnabled);
      const rewritten = applyRequestReasoning(payload ?? event.payload, ctx.model?.api, mode);
      return rewritten === event.payload ? undefined : rewritten;
    } finally {
      // Pi continues the ordinary request after a hook throws, so publish this turn even on replay failure.
      try {
        runtime.snapshots.recordProviderRequest(
          ctx.sessionManager.getSessionId(),
          capableModel(ctx.model),
          () => canonicalMessages(ctx.sessionManager.getBranch()),
          () => ctx.getSystemPrompt(),
          () => ({ payload: event.payload, inputs: providerRequestInputs(pi, ctx), replay }),
        );
      } catch (error) {
        runtime.warnOnce(
          ctx,
          "request-snapshot",
          `Could not record the provider request snapshot. ${displayError(error)}`,
        );
      }
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    runtime.snapshots.endRequest();
    runtime.turnState.endRequest();
    runtime.persistent.current?.endRequest(event.message);
  });

  pi.on("agent_settled", (_event, ctx) => {
    runtime.turnState.reset();
    runtime.persistent.current?.settle();
    runtime.snapshots.recordSettledRun(
      ctx.sessionManager.getSessionId(),
      capableModel(ctx.model),
      () => providerRequestInputs(pi, ctx),
    );
  });
}
