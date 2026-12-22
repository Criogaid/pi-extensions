/**
 * Persistent widget above the editor showing the foreground session's task
 * list. Loaded lazily (see overlay-loader.ts) so sessions without tasks never
 * pay for it.
 *
 * Display rules:
 * - every task is inspectable; the panel hides when all tasks are completed or skipped;
 * - past the row budget the list becomes a window over the full list: the
 *   mouse wheel moves it (Pi's fullscreen renderer captures the mouse; Pi 0.85+)
 *   and the footer counts the rows hidden above and below. Pi's tool-output
 *   expansion still shows every task;
 * - a left click collapses or expands the panel in fullscreen mode, as the
 *   shortcut does in every mode;
 * - a changed list opens the window at the first task in progress, else the
 *   first unfinished task; a write that changes nothing keeps the window;
 * - completed and skipped tasks remain in state and can be reopened through TaskWrite.
 */

import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  MouseRegion,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { formatThemedLine } from "./format.ts";
import { COLLAPSE_KEY_OFF } from "../config.ts";
import { countTasks, isUnfinished, openBlockers, panelTasks } from "../model.ts";
import type { Task } from "../schema.ts";
import { getForegroundState } from "../store.ts";

const WIDGET_KEY = "pi-todos";

export interface OverlayOptions {
  /** Content-row budget, heading included. */
  maxWidgetLines: number;
  /** The key bound to `toggleCollapse`, or `COLLAPSE_KEY_OFF`; shown in the collapsed hint. */
  collapseKey: string;
}

export interface OverlayWindow {
  visible: readonly Task[];
  above: number;
  below: number;
}

/** Clip `tasks` to a `rows`-high window at `scrollTop`, counting the rows it hides. */
export function windowTasks(
  tasks: readonly Task[],
  rows: number,
  scrollTop: number,
): OverlayWindow {
  const maxScrollTop = Math.max(0, tasks.length - rows);
  const top = Math.max(0, Math.min(maxScrollTop, Math.trunc(scrollTop)));
  const visible = tasks.slice(top, top + rows);
  return { visible, above: top, below: tasks.length - top - visible.length };
}

function listKey(tasks: readonly Task[]): string {
  return JSON.stringify(tasks);
}

/** Where a changed list's window opens: the first task in progress, else the first unfinished task, else the top. */
function focusIndex(tasks: readonly Task[]): number {
  const active = tasks.findIndex((task) => task.status === "in_progress");
  if (active !== -1) return active;
  const unfinished = tasks.findIndex(isUnfinished);
  return unfinished === -1 ? 0 : unfinished;
}

export class TodoOverlay {
  private uiCtx: ExtensionUIContext | undefined;
  private tui: TUI | undefined;
  private registered = false;
  private collapsed = false;
  /**
   * Requested window offset into the current list; it may point past the last
   * full window, which rendering clamps. `scrolledKey` is the list it belongs to.
   */
  private scrollTop = 0;
  private scrolledKey: string | undefined;
  private readonly options: OverlayOptions;

  constructor(options: OverlayOptions) {
    this.options = options;
  }

  setUICtx(ctx: ExtensionUIContext): void {
    // A new UI context (after /reload) needs a fresh registration.
    if (ctx !== this.uiCtx) {
      this.uiCtx = ctx;
      this.registered = false;
      this.tui = undefined;
    }
  }

  /** Register, refresh or unregister the widget to match the current list. */
  update(): void {
    if (!this.uiCtx) return;
    const tasks = this.tasks();
    if (tasks.length === 0) {
      if (this.registered) this.uiCtx.setWidget(WIDGET_KEY, undefined);
      this.registered = false;
      this.tui = undefined;
      return;
    }
    this.anchorScroll(tasks);
    if (this.registered) {
      this.tui?.requestRender();
      return;
    }
    this.uiCtx.setWidget(
      WIDGET_KEY,
      (tui, factoryTheme) => {
        this.tui = tui;
        const panel = {
          // Read the theme per render so theme switches apply; nothing is cached.
          render: (width: number) => this.render(this.uiCtx?.theme ?? factoryTheme, width),
          invalidate: () => {
            // Nothing is cached, so there is nothing to drop.
          },
        };
        return new MouseRegion(panel, (event) => this.onMouse(event));
      },
      { placement: "aboveEditor" },
    );
    this.registered = true;
  }

  toggleCollapse(): void {
    this.collapsed = !this.collapsed;
    // Force a full redraw: the widget height changes.
    this.tui?.requestRender(true);
  }

  isRegistered(): boolean {
    return this.registered;
  }

  dispose(): void {
    try {
      if (this.uiCtx && this.registered) this.uiCtx.setWidget(WIDGET_KEY, undefined);
    } finally {
      this.uiCtx = undefined;
      this.tui = undefined;
      this.registered = false;
    }
  }

  private tasks(): readonly Task[] {
    return panelTasks(getForegroundState());
  }

  /** Move the window to the current work when the list content has changed. */
  private anchorScroll(tasks: readonly Task[]): void {
    const key = listKey(tasks);
    if (key !== this.scrolledKey) {
      this.scrolledKey = key;
      this.scrollTop = focusIndex(tasks);
    }
  }

  /** Content rows the window shows; on overflow the footer takes one of them. */
  private windowRows(tasks: readonly Task[]): number {
    const budget = Math.max(this.options.maxWidgetLines - 1, 1);
    // Pi's tool-output expansion (ctrl+o by default) also expands this widget.
    if (this.uiCtx?.getToolsExpanded?.() === true) return tasks.length;
    return tasks.length > budget ? Math.max(budget - 1, 1) : budget;
  }

  /** The ways to expand a collapsed panel that work now; Pi delivers clicks only in fullscreen mode. */
  private expandActions(): string[] {
    const actions: string[] = [];
    if (this.options.collapseKey !== COLLAPSE_KEY_OFF) actions.push(this.options.collapseKey);
    if (this.tui?.mode === "fullscreen") actions.push("click");
    return actions;
  }

  /**
   * A panel collapsed by a click shows expanded while nothing could expand it:
   * the shortcut is off and Pi has switched to regular mode.
   */
  private isCollapsed(): boolean {
    return this.collapsed && this.expandActions().length > 0;
  }

  private onMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click") return this.onClick(event);
    if (event.type === "wheel") return this.onWheel(event);
    return undefined;
  }

  /** Pi sends no click after a drag, so selecting task text does not toggle the panel. */
  private onClick(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // The last row is the blank spacer below the panel.
    if (event.button !== "left" || event.y >= event.height - 1) return undefined;
    this.collapsed = !this.collapsed;
    return { handled: true };
  }

  /**
   * The wheel is consumed only while the list overflows. At the window's edges
   * the event stays unhandled so the host keeps its default wheel behavior.
   */
  private onWheel(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.isCollapsed()) return undefined;
    const lines = Math.trunc(event.wheelDelta ?? 0);
    if (lines === 0) return undefined;
    const tasks = this.tasks();
    const maxScrollTop = tasks.length - this.windowRows(tasks);
    if (maxScrollTop <= 0) return undefined;
    this.anchorScroll(tasks);
    // Move from where the window is drawn, not from a requested offset past the end.
    const current = Math.min(maxScrollTop, this.scrollTop);
    const next = Math.max(0, Math.min(maxScrollTop, current + lines));
    if (next === current) return undefined;
    this.scrollTop = next;
    return { handled: true };
  }

  private render(theme: Theme, width: number): string[] {
    const state = getForegroundState();
    const tasks = panelTasks(state);
    if (tasks.length === 0) return [];
    const clip = (line: string) => truncateToWidth(line, width, "…");
    const counts = countTasks(tasks);
    const heading = clip(
      `${theme.fg("accent", "●")} ${theme.fg("accent", `Tasks (${counts.completed}/${counts.total})`)}`,
    );

    if (this.isCollapsed()) {
      const hint = `${this.expandActions().join(" or ")} to expand`;
      return [heading, clip(`${theme.fg("dim", "└─")} ${theme.fg("dim", hint)}`), ""];
    }

    const rows = this.windowRows(tasks);
    const win = windowTasks(tasks, rows, this.scrollTop);
    const body = win.visible.map((task) =>
      formatThemedLine(task, openBlockers(state, task), theme),
    );
    if (win.above + win.below > 0) {
      const parts: string[] = [];
      if (win.above > 0) parts.push(`↑ ${win.above} above`);
      if (win.below > 0) parts.push(`↓ ${win.below} below`);
      body.push(theme.fg("dim", parts.join(" · ")));
    }
    const lines = body.map((row, index) =>
      clip(`${theme.fg("dim", index === body.length - 1 ? "└─" : "├─")} ${row}`),
    );
    // Trailing spacer: Pi pads above widgets but not below, so keep the panel off the editor border.
    return [heading, ...lines, ""];
  }
}
