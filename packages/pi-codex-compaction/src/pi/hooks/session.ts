import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { capableModel } from "../capability.ts";

import {
  STATUS_KEY,
  INCOMPATIBLE_BACKEND_WARNING,
  activeCheckpoint,
  compatibleIdentity,
} from "../compaction.ts";
import type { CompactionRuntime } from "../runtime.ts";

/** Resets per-session state on session events and warns when a model switch strands a checkpoint. */
export function registerSessionHooks(pi: ExtensionAPI, runtime: CompactionRuntime): void {
  pi.on("session_start", async (_event, ctx) => {
    runtime.warnings.clear();
    runtime.snapshots.reset();
    runtime.turnState.reset();
    runtime.persistent.reset();
    await runtime.reloadSwitches(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    runtime.snapshots.reset();
    runtime.turnState.reset();
    runtime.persistent.afterTree(ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    runtime.persistent.select(event.model, ctx);
    runtime.turnState.selectModel(ctx.sessionManager.getSessionId(), capableModel(event.model));
    const checkpoint = activeCheckpoint(ctx);
    if (!checkpoint || (await compatibleIdentity(checkpoint, ctx, event.model))) return;
    runtime.warnOnce(
      ctx,
      `${checkpoint.checkpointId}:${event.model.provider}:${event.model.id}`,
      INCOMPATIBLE_BACKEND_WARNING,
    );
  });

  pi.on("session_shutdown", (_event, ctx) => {
    runtime.shutdown();
    runtime.warnings.clear();
    runtime.snapshots.reset();
    runtime.turnState.reset();
    runtime.persistent.reset();
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
