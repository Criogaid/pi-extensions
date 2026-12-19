import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requirePiVersion } from "./generated/host-version.ts";
import { registerDistillStatsCommand } from "./pi/commands/distill-stats.ts";
import { createConfigReader } from "./pi/config.ts";
import { registerCodemodeTracking } from "./pi/hooks/codemode-tracking.ts";
import { registerToolResultDistill } from "./pi/hooks/tool-result.ts";
import { createDistillState } from "./pi/session-state.ts";

export default function (pi: ExtensionAPI): void {
  requirePiVersion("pi-shell-distill", "1.5.0");
  const state = createDistillState();
  registerCodemodeTracking(pi, state);
  registerToolResultDistill(pi, state, createConfigReader(pi));
  registerDistillStatsCommand(pi, state.stats);
}
