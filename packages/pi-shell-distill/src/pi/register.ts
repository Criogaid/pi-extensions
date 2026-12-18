import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDistillStatsCommand } from "./commands/distill-stats.ts";
import { DEFAULT_CONFIG, loadSettingsConfig, type ShellDistillConfig } from "./config.ts";
import { registerCodemodeTracking } from "./hooks/codemode-tracking.ts";
import { registerToolResultDistill } from "./hooks/tool-result.ts";
import { createDistillState, type DistillSessionStats } from "./session-state.ts";

export { loadSettingsConfig, type ShellDistillConfig } from "./config.ts";
export type { DistillSessionStats } from "./session-state.ts";

/**
 * Register the deterministic `tool_result` distillation hooks and `/distill-stats` command.
 */
export function registerShellDistill(
  pi: ExtensionAPI,
  overrides: Partial<ShellDistillConfig> = {},
): { readonly stats: DistillSessionStats } {
  const configByCwd = new Map<string, ShellDistillConfig>();
  const getSessionConfig = (cwd?: string): ShellDistillConfig => {
    const key = cwd ? resolve(cwd) : "";
    const cached = configByCwd.get(key);
    if (cached !== undefined) return cached;
    const resolved: ShellDistillConfig = {
      ...DEFAULT_CONFIG,
      ...loadSettingsConfig(cwd),
      ...overrides,
    };
    configByCwd.set(key, resolved);
    return resolved;
  };

  const state = createDistillState();

  pi.on("session_start", () => {
    configByCwd.clear();
  });

  registerCodemodeTracking(pi, state);
  registerToolResultDistill(pi, state, getSessionConfig);
  registerDistillStatsCommand(pi, state.stats);

  return { stats: state.stats };
}
