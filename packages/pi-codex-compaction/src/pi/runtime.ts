import { resolve } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerPersistentCommand } from "./persistent-session.ts";
import {
  COMPACTION_SETTINGS_RELATIVE_PATH,
  DEFAULT_REASONING_EFFORT_UPDATES_ENABLED,
  loadCompactionSettings,
  type CompactionSwitches,
} from "./fallback-settings.ts";
import { registerCompactionCommand } from "./commands/compaction.ts";
import { RequestSnapshotTracker } from "./request-snapshot.ts";
import { TurnStateTracker } from "./turn-state.ts";

import { displayError } from "./compaction.ts";

/**
 * State the compaction, session and request hooks share. Creating it registers /compaction and
 * /persistent, whose saved settings and persistent sessions feed this state.
 */
export function createCompactionRuntime(pi: ExtensionAPI) {
  const compactionSettingsPath = resolve(getAgentDir(), COMPACTION_SETTINGS_RELATIVE_PATH);
  let switches: Promise<CompactionSwitches> | undefined;
  const readSwitches = async (ctx: ExtensionContext): Promise<CompactionSwitches> => {
    try {
      return (await loadCompactionSettings(compactionSettingsPath)).configuration;
    } catch (error) {
      if (ctx.hasUI)
        ctx.ui.notify(
          `Could not read compaction settings; Codex reasoning effort updates are Off. ${displayError(error)}`,
          "warning",
        );
      return {
        remoteCompactionEnabled: false,
        reasoningEffortUpdatesEnabled: DEFAULT_REASONING_EFFORT_UPDATES_ENABLED,
      };
    }
  };
  // Publish reads before awaiting them so a later menu save cannot be overwritten by an older read.
  const currentSwitches = (ctx: ExtensionContext) => (switches ??= readSwitches(ctx));
  registerCompactionCommand(pi, compactionSettingsPath, (saved) => {
    switches = Promise.resolve(saved);
  });
  const persistent = registerPersistentCommand(pi);
  const warnings = new Set<string>();
  const snapshots = new RequestSnapshotTracker();
  const turnState = new TurnStateTracker();
  let latestRun = 0;
  let live = true;
  const warnOnce = (ctx: ExtensionContext, key: string, message: string) => {
    const scoped = `${ctx.sessionManager.getSessionId()}:${key}`;
    if (warnings.has(scoped)) return;
    warnings.add(scoped);
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
  };

  return {
    settingsPath: compactionSettingsPath,
    persistent,
    snapshots,
    turnState,
    warnings,
    currentSwitches,
    warnOnce,
    /** Starts a fresh settings read and waits for it. */
    async reloadSwitches(ctx: ExtensionContext): Promise<void> {
      switches = readSwitches(ctx);
      await switches;
    },
    get live() {
      return live;
    },
    get latestRun() {
      return latestRun;
    },
    /** Numbers a new compaction run; only the latest run owns the status line. */
    beginRun(): number {
      return ++latestRun;
    },
    shutdown(): void {
      live = false;
    },
  };
}

export type CompactionRuntime = ReturnType<typeof createCompactionRuntime>;
