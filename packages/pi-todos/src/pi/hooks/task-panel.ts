import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { COLLAPSE_KEY_OFF, type TaskSettings } from "../config.ts";
import { formatError, type SessionCtx, sessionIdOf, unlessStale } from "../host.ts";
import { panelTasks } from "../model.ts";
import { TASK_WRITE } from "../names.ts";
import { replayFromBranch } from "../persistence.ts";
import type { TodoOverlay } from "../render/overlay.ts";
import {
  isStaleOverlayModuleError,
  makeOverlayLoader,
  type OverlayImporter,
} from "../render/overlay-loader.ts";
import {
  clearForeground,
  evictSession,
  failSession,
  getForeground,
  getForegroundState,
  setForeground,
  setTaskState,
} from "../store.ts";

/** Delay before pre-warming the overlay module, so Pi's startup work settles first. */
export const PREWARM_DELAY_MS = 2000;

/**
 * Restores each session's task list from its branch and keeps the foreground session's overlay in step.
 * The collapse shortcut is registered here because it acts on the overlay this closure owns.
 */
export function registerTaskPanel(
  pi: ExtensionAPI,
  settings: TaskSettings,
  importOverlay?: OverlayImporter,
): void {
  const loadOverlay = makeOverlayLoader(importOverlay);
  let overlay: TodoOverlay | undefined;
  let ui: ExtensionUIContext | undefined;
  // Bumped whenever the foreground UI binding changes, so an overlay import
  // that resolves late cannot bind to a context that has since gone away.
  let uiGeneration = 0;
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined;

  async function refreshOverlay(generation = uiGeneration): Promise<void> {
    if (!ui || (!overlay && panelTasks(getForegroundState()).length === 0)) return;
    const { TodoOverlay } = await loadOverlay();
    if (generation !== uiGeneration || !ui) return;
    overlay ??= new TodoOverlay({
      maxWidgetLines: settings.maxWidgetLines,
      collapseKey: settings.collapseKey,
    });
    overlay.setUICtx(ui);
    overlay.update();
  }

  /** A failed refresh only costs this redraw; the latched stale-module error needs a restart, so surface it. */
  async function refreshOverlaySafely(): Promise<void> {
    try {
      await refreshOverlay();
    } catch (error) {
      if (isStaleOverlayModuleError(error)) throw error;
      console.warn(
        `[pi-todos] overlay refresh failed (will retry on next update): ${formatError(error)}`,
      );
    }
  }

  /** Replay a session's list from its branch. Returns its id, or undefined if the ctx is stale. */
  function restore(ctx: SessionCtx): string | undefined {
    return unlessStale(() => {
      const id = sessionIdOf(ctx);
      try {
        setTaskState(id, replayFromBranch(ctx.sessionManager.getBranch()));
      } catch (error) {
        failSession(id, error instanceof Error ? error : new Error(String(error)));
        if (id === getForeground()) {
          uiGeneration++;
          overlay?.dispose();
        }
        throw error;
      }
      return id;
    });
  }

  if (settings.collapseKey !== COLLAPSE_KEY_OFF) {
    // loadSettings accepts only collapse keys that isValidCollapseKeySpec recognizes.
    pi.registerShortcut(settings.collapseKey as KeyId, {
      description: "Collapse or expand the task overlay",
      handler: (ctx) => {
        if (ctx.hasUI && overlay?.isRegistered()) overlay.toggleCollapse();
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    const session = unlessStale(() => ({
      id: sessionIdOf(ctx),
      ui: ctx.hasUI ? ctx.ui : undefined,
    }));
    if (!session) return;
    // Bind the first UI-bearing session before restoring so selecting a valid branch after a failed start still owns the panel.
    if (session.ui && getForeground() === undefined) setForeground(session.id);
    if (session.ui && session.id === getForeground()) {
      ui = session.ui;
      clearTimeout(prewarmTimer);
      // A failed warm-up is retried by the next actual overlay update.
      prewarmTimer = setTimeout(() => void loadOverlay().catch(() => undefined), PREWARM_DELAY_MS);
      prewarmTimer.unref?.();
    }
    const id = restore(ctx);
    if (id !== undefined && session.ui && id === getForeground())
      await refreshOverlay(++uiGeneration);
  });

  const restoreAndRefresh = async (ctx: SessionCtx) => {
    const id = restore(ctx);
    if (id !== undefined && id === getForeground()) await refreshOverlay();
  };
  pi.on("session_compact", (_event, ctx) => restoreAndRefresh(ctx));
  pi.on("session_tree", (_event, ctx) => restoreAndRefresh(ctx));

  pi.on("session_shutdown", async (_event, ctx) => {
    // Only a runner that bound the foreground UI falls back to the foreground session when its ctx is stale.
    const id = unlessStale(() => sessionIdOf(ctx)) ?? (ui ? getForeground() : undefined);
    if (id === undefined) return;
    evictSession(id);
    if (id !== getForeground()) return;
    uiGeneration++;
    clearTimeout(prewarmTimer);
    ui = undefined;
    try {
      overlay?.dispose();
    } finally {
      overlay = undefined;
      clearForeground();
    }
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (event.toolName !== TASK_WRITE || event.isError) return;
    if (unlessStale(() => sessionIdOf(ctx)) !== getForeground()) return;
    await refreshOverlaySafely();
  });
}
