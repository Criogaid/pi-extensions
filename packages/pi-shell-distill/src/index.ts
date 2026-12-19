import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDistillStatsCommand } from "./pi/commands/distill-stats.ts";
import { createConfigReader } from "./pi/config.ts";
import { registerCodemodeTracking } from "./pi/hooks/codemode-tracking.ts";
import { registerToolResultDistill } from "./pi/hooks/tool-result.ts";
import { createDistillState } from "./pi/session-state.ts";

export default function (pi: ExtensionAPI): void {
  const state = createDistillState();
  registerCodemodeTracking(pi, state);
  registerToolResultDistill(pi, state, createConfigReader(pi));
  registerDistillStatsCommand(pi, state.stats);
}
