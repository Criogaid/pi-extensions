import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { sanitizeInline } from "../../generated/terminal-text.ts";
import { capableModel } from "../capability.ts";
import { parseCheckpointDetails } from "../checkpoint.ts";
import { selectReasoningMode } from "../effort-updates.ts";
import { REMOTE_COMPACTION_PROTOCOL } from "../protocol.ts";
import { loadCompactionSettings, type CompactionConfiguration } from "../fallback-settings.ts";

import {
  STATUS_KEY,
  COMPLETION_ENTRY_TYPE,
  INCOMPATIBLE_BACKEND_WARNING,
  type CompletionEntryData,
  compatibleIdentity,
  displayError,
  createCompactionRun,
  compactFallback,
  compactRemotely,
} from "../compaction.ts";
import type { CompactionRuntime } from "../runtime.ts";

/** Runs compaction and announces completed checkpoints. */
export function registerCompactionHooks(pi: ExtensionAPI, runtime: CompactionRuntime): void {
  pi.registerEntryRenderer<CompletionEntryData>(COMPLETION_ENTRY_TYPE, (entry, _options, theme) => {
    const message = entry.data?.message;
    return typeof message === "string"
      ? new Text(theme.fg("success", sanitizeInline(message)), 0, 0)
      : undefined;
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!runtime.live) return { cancel: true };
    const runNumber = runtime.beginRun();
    const sessionId = ctx.sessionManager.getSessionId();
    const { signal } = event;
    const sameSession = () => runtime.live && ctx.sessionManager.getSessionId() === sessionId;
    const ownsStatus = () => runNumber === runtime.latestRun && sameSession();
    // A model switch leaves the run on its starting model, as in Pi's compaction.
    const owned = () => !signal.aborted && sameSession();
    try {
      const requestSnapshots = runtime.snapshots.current();
      const supported = capableModel(ctx.model);
      // Capture before the awaits below: a model switch while settings load replaces the turn's slot.
      const compactionTurnState = runtime.turnState.compactionSlot(sessionId, supported);
      const timedRequest = runtime.persistent.forRequest(ctx)?.compactionRequest();
      if (!owned()) return { cancel: true };
      const active = runtime.currentSwitches(ctx);
      let configuration: CompactionConfiguration;
      try {
        configuration = (await loadCompactionSettings(runtime.settingsPath)).configuration;
      } catch (error) {
        if (owned() && ctx.hasUI) {
          ctx.ui.notify(
            `Could not read compaction settings; compaction stopped. ${displayError(error)}`,
            "error",
          );
        }
        return { cancel: true };
      }
      const reasoningMode = selectReasoningMode(
        timedRequest,
        (await active).reasoningEffortUpdatesEnabled,
      );
      if (!owned()) return { cancel: true };

      const run = createCompactionRun(pi, event, ctx, configuration, {
        sessionId,
        reasoningMode,
        owned,
        ownsStatus,
      });

      const result =
        configuration.remoteCompactionEnabled && supported
          ? await compactRemotely(
              pi,
              event,
              ctx,
              run,
              supported,
              requestSnapshots,
              compactionTurnState,
              runtime.persistent.isOwnedClockTool,
            )
          : await compactFallback(event, ctx, run, undefined);
      return owned() ? result : { cancel: true };
    } finally {
      if (ownsStatus()) ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    const details = event.fromExtension
      ? parseCheckpointDetails(event.compactionEntry.details)
      : undefined;
    runtime.persistent.afterCompaction(details, ctx);
    if (!details) return;
    pi.appendEntry<CompletionEntryData>(COMPLETION_ENTRY_TYPE, {
      message:
        details.version === 2
          ? `Layered text fallback completed for ${details.provider}/${details.modelId}.`
          : `Codex Remote Compaction V2 completed for ${details.provider}/${details.modelId}.`,
      protocol: REMOTE_COMPACTION_PROTOCOL,
      checkpointId: details.checkpointId,
    });
    // The model may have switched to another backend while compaction ran.
    if (await compatibleIdentity(details, ctx)) return;
    runtime.warnOnce(ctx, `${details.checkpointId}:backend`, INCOMPATIBLE_BACKEND_WARNING);
  });
}
