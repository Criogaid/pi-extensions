/** The TUI side of background work: a running count in the footer and a card per background run below the editor. */

import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { UI_KEY } from "../names.ts";
import { formatRunGlance, formatToolCall, inlineText, statusIcon } from "./cards.ts";
import { preview } from "../../core/text.ts";
import type { SubagentRegistry } from "../runner.ts";

/**
 * A widget string is drawn as exactly one row; a line break in it (a multi-line command) would draw
 * over the next run's row, so breaks and tabs become spaces before it is cut to the width.
 */
function widgetLine(line: string, width: number): string {
  return truncateToWidth(line.replace(/[\t\r\n]+/g, " "), width);
}

export class StatusDisplay {
  private ui: ExtensionUIContext | undefined;
  private widgetTui: TUI | undefined;

  private readonly registry: SubagentRegistry;

  constructor(registry: SubagentRegistry) {
    this.registry = registry;
  }

  /** Starts drawing into this UI; the previous widget belongs to the old one. */
  attach(ui: ExtensionUIContext | undefined): void {
    this.ui = ui;
    this.widgetTui = undefined;
  }

  /** Clears what is drawn and lets go of the UI. */
  detach(): void {
    this.ui?.setStatus(UI_KEY, undefined);
    if (this.widgetTui) this.ui?.setWidget(UI_KEY, undefined);
    this.ui = undefined;
    this.widgetTui = undefined;
  }

  refresh(): void {
    const ui = this.ui;
    if (!ui) return;
    const active = this.registry.activeRuns();
    const running = active.filter((a) => a.run.status === "running").length;
    const queued = active.length - running;
    ui.setStatus(
      UI_KEY,
      active.length > 0
        ? ui.theme.fg(
            "accent",
            `⧉ ${running} subagent${running === 1 ? "" : "s"}${queued ? ` +${queued} queued` : ""}`,
          )
        : undefined,
    );

    if (active.length === 0) {
      if (this.widgetTui) ui.setWidget(UI_KEY, undefined);
      this.widgetTui = undefined;
      return;
    }
    if (this.widgetTui) {
      this.widgetTui.requestRender();
      return;
    }
    ui.setWidget(
      UI_KEY,
      (tui) => {
        this.widgetTui = tui;
        return {
          render: (width: number) => this.lines(ui.theme, width),
          invalidate: () => {
            // Lines are rebuilt on every render; nothing is cached.
          },
        };
      },
      { placement: "belowEditor" },
    );
  }

  /** Two lines per background run, so a narrow window still shows both: who and how far, then what now. */
  private lines(theme: Theme, width: number): string[] {
    return this.registry.activeRuns().flatMap(({ run }) => {
      const last = run.items.at(-1);
      const activity = !last
        ? theme.fg("muted", run.status === "queued" ? "queued" : "starting")
        : last.type === "toolCall"
          ? formatToolCall(last.name, last.args, theme.fg.bind(theme))
          : theme.fg("toolOutput", inlineText(preview(last.text, width)));
      const glance = inlineText(formatRunGlance(run.usage, run.model, run.thinking));
      const header = `${statusIcon(run.status, theme)} ${theme.fg("accent", inlineText(run.name))}${theme.fg("muted", ` · ${inlineText(run.session)}`)}${glance ? theme.fg("dim", ` · ${glance}`) : ""}`;
      return [widgetLine(header, width), widgetLine(`  ${activity}`, width)];
    });
  }
}
