/**
 * Terminal rendering, adapted from Pi's official examples/extensions/subagent (MIT): the same
 * token/usage formatting, tool-call previews and collapsed/expanded layouts, reshaped around run
 * records instead of single/parallel/chain modes.
 */

import * as os from "node:os";
import {
  formatReadLineRange,
  getMarkdownTheme,
  type KeybindingHints,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Markdown,
  MouseRegion,
  Spacer,
  Text,
} from "@earendil-works/pi-tui";
import { escapeControls, sanitizeInline } from "../../generated/terminal-text.ts";
import { type DisplayItem, isFinished, type RunRecord, type RunStatus } from "../runner.ts";
import { addUsage, emptyUsage, type UsageStats } from "../usage.ts";

/** One-line terminal text: a run of tabs and line breaks reads as one space, as in the status widget. */
export function inlineText(text: string): string {
  return sanitizeInline(text.replace(/[\t\r\n\u2028\u2029]+/g, " "));
}

const COLLAPSED_ITEM_COUNT = 10;
const COLLAPSED_ITEMS_PER_RUN = 5;

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage: UsageStats, model?: string, thinking?: string): string {
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
  if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  if (model) parts.push(thinking ? `${model} (${thinking})` : model);
  return parts.join(" ");
}

/** A live run at a glance, for the one-line summary below the editor: model, turns, cost and context. */
export function formatRunGlance(usage: UsageStats, model?: string, thinking?: string): string {
  const parts: string[] = [];
  // The provider is left out to keep the line short; the result shows it.
  const id = model?.slice(model.indexOf("/") + 1);
  if (id) parts.push(thinking ? `${id} (${thinking})` : id);
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.cost.total) parts.push(`$${usage.cost.total.toFixed(2)}`);
  if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  return parts.join(" · ");
}

type Fg = Theme["fg"];

function shortenPath(p: string): string {
  const home = os.homedir();
  const inside =
    p.startsWith(`${home}/`) || (process.platform === "win32" && p.startsWith(`${home}\\`));
  return p === home || inside ? `~${p.slice(home.length)}` : p;
}

export function formatToolCall(toolName: string, args: Record<string, unknown>, fg: Fg): string {
  const pathArg = (fallback: string) =>
    inlineText(shortenPath(String(args.file_path || args.path || fallback)));

  switch (toolName) {
    case "bash":
    case "powershell": {
      const command = inlineText(String(args.command || "..."));
      const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
      return fg("muted", "$ ") + fg("toolOutput", preview);
    }
    case "read": {
      const lineRange = formatReadLineRange(args.offset, args.limit);
      return (
        fg("muted", "read ") +
        fg("accent", pathArg("...")) +
        (lineRange ? fg("warning", lineRange) : "")
      );
    }
    case "write": {
      const lines = String(args.content || "").split("\n").length;
      return (
        fg("muted", "write ") +
        fg("accent", pathArg("...")) +
        (lines > 1 ? fg("dim", ` (${lines} lines)`) : "")
      );
    }
    case "edit":
      return fg("muted", "edit ") + fg("accent", pathArg("..."));
    case "ls":
      return fg("muted", "ls ") + fg("accent", pathArg("."));
    case "find":
      return (
        fg("muted", "find ") +
        fg("accent", inlineText(String(args.pattern || "*"))) +
        fg("dim", ` in ${pathArg(".")}`)
      );
    case "grep":
      return (
        fg("muted", "grep ") +
        fg("accent", `/${inlineText(String(args.pattern || ""))}/`) +
        fg("dim", ` in ${pathArg(".")}`)
      );
    default: {
      const argsStr = inlineText(JSON.stringify(args) ?? "");
      const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
      return fg("accent", inlineText(toolName)) + fg("dim", ` ${preview}`);
    }
  }
}

export function statusIcon(status: RunStatus, theme: Theme): string {
  switch (status) {
    case "queued":
      return theme.fg("muted", "◌");
    case "running":
      return theme.fg("warning", "⏳");
    case "done":
      return theme.fg("success", "✓");
    case "aborted":
      return theme.fg("warning", "■");
    case "failed":
      return theme.fg("error", "✗");
  }
}

function runHeader(run: RunRecord, theme: Theme): string {
  let text = `${statusIcon(run.status, theme)} ${theme.fg("toolTitle", theme.bold(inlineText(run.name)))}`;
  text += theme.fg("muted", ` · ${inlineText(run.session)}`);
  if (run.status === "failed" || run.status === "aborted")
    text += ` ${theme.fg("error", `[${run.status}]`)}`;
  return text;
}

/** The last `limit` items, with the first three lines of each text. */
function renderItems(items: DisplayItem[], theme: Theme, limit: number): string {
  const toShow = items.slice(-limit);
  const skipped = items.length - toShow.length;
  let text = skipped > 0 ? theme.fg("muted", `... ${skipped} earlier items\n`) : "";
  for (const item of toShow) {
    if (item.type === "text") {
      const preview = escapeControls(item.text.split("\n").slice(0, 3).join("\n"));
      text += `${theme.fg("toolOutput", preview)}\n`;
    } else {
      text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
    }
  }
  return text.trimEnd();
}

function idleNote(run: RunRecord): string {
  if (run.status === "queued") return "(queued...)";
  if (run.status === "running") return "(running...)";
  return "(no output)";
}

function addExpandedRun(container: Container, run: RunRecord, theme: Theme): void {
  container.addChild(new Text(runHeader(run, theme), 0, 0));
  if (run.error)
    container.addChild(new Text(theme.fg("error", `Error: ${escapeControls(run.error)}`), 0, 0));
  container.addChild(
    new Text(theme.fg("muted", "Task: ") + theme.fg("dim", escapeControls(run.task)), 0, 0),
  );
  const field = (label: string, value: string) =>
    container.addChild(
      new Text(theme.fg("muted", `${label}: `) + theme.fg("dim", inlineText(value)), 0, 0),
    );
  if (run.agent) field("Agent", run.agent);
  if (run.model) field("Model", run.thinking ? `${run.model} (${run.thinking})` : run.model);
  if (run.cwd !== undefined) field("Cwd", shortenPath(run.cwd));
  if (run.tools !== undefined) field("Tools", run.tools.length > 0 ? run.tools.join(", ") : "none");
  if (run.role) field("Role", run.role);
  for (const item of run.items) {
    if (item.type === "toolCall") {
      container.addChild(
        new Text(
          theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
          0,
          0,
        ),
      );
    }
  }
  if (run.output) {
    container.addChild(new Spacer(1));
    container.addChild(new Markdown(escapeControls(run.output.trim()), 0, 0, getMarkdownTheme()));
  } else if (run.items.length === 0) {
    container.addChild(new Text(theme.fg("muted", idleNote(run)), 0, 0));
  }
  const usage = formatUsageStats(run.usage, run.model, run.thinking);
  if (usage) container.addChild(new Text(theme.fg("dim", usage), 0, 0));
}

function collapsedRun(run: RunRecord, theme: Theme, limit: number): string {
  let text = runHeader(run, theme);
  if (run.error) text += `\n${theme.fg("error", `Error: ${escapeControls(run.error)}`)}`;
  if (run.items.length === 0) text += `\n${theme.fg("muted", idleNote(run))}`;
  else text += `\n${renderItems(run.items, theme, limit)}`;
  return text;
}

/**
 * Cards toggled by a click, with the expansion they were clicked under. Pi rebuilds a message, calling its
 * renderer again, when it invalidates the display (theme change, syntax highlighting loaded), so the
 * click outlives that and gives way only once the expand key changes the expansion.
 */
const clicked = new WeakMap<RunRecord[], { open: boolean; under: boolean }>();

/**
 * A follow-up message with background results, as a card like Pi's tool results: the same background for
 * their status, and a left click toggles it. The expand key sets every card again.
 */
export function renderResultCard(
  runs: RunRecord[],
  expanded: boolean,
  outputPad: number,
  theme: Theme,
  hints: KeybindingHints,
): Component {
  const background = runs.every((run) => run.status === "done")
    ? "toolSuccessBg"
    : runs.every(isFinished)
      ? "toolErrorBg"
      : "toolPendingBg";
  const card = new Box(outputPad, 1, (text) => theme.bg(background, text));
  const show = (open: boolean) => {
    card.clear();
    card.addChild(
      new MouseRegion(renderRuns(runs, open, theme, hints), (event) => {
        if (event.type !== "click" || event.button !== "left") return undefined;
        clicked.set(runs, { open: !open, under: expanded });
        show(!open);
        return { handled: true };
      }),
    );
  };
  const click = clicked.get(runs);
  if (click?.under !== expanded) clicked.delete(runs);
  show(click?.under === expanded ? click.open : expanded);
  return card;
}

function expandHint(theme: Theme, hints: KeybindingHints): string {
  return `${theme.fg("muted", "(")}${hints.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** One run renders like the official single mode; several like its parallel mode. */
export function renderRuns(
  runs: RunRecord[],
  expanded: boolean,
  theme: Theme,
  hints: KeybindingHints,
): Component {
  if (runs.length === 1) {
    const run = runs[0];
    if (expanded) {
      const container = new Container();
      addExpandedRun(container, run, theme);
      return container;
    }
    let text = collapsedRun(run, theme, COLLAPSED_ITEM_COUNT);
    if (run.items.length > COLLAPSED_ITEM_COUNT) text += `\n${expandHint(theme, hints)}`;
    const usage = formatUsageStats(run.usage, run.model, run.thinking);
    if (usage) text += `\n${theme.fg("dim", usage)}`;
    return new Text(text, 0, 0);
  }

  const finished = runs.filter(isFinished).length;
  const failed = runs.filter((r) => r.status === "failed" || r.status === "aborted").length;
  const queued = runs.filter((r) => r.status === "queued").length;
  const running = runs.length - finished - queued;
  const pending = finished < runs.length;
  const icon = pending
    ? theme.fg("warning", "⏳")
    : failed > 0
      ? theme.fg("warning", "◐")
      : theme.fg("success", "✓");
  const status = pending
    ? [
        `${finished}/${runs.length} done`,
        running && `${running} running`,
        queued && `${queued} queued`,
      ]
        .filter(Boolean)
        .join(", ")
    : `${runs.length - failed}/${runs.length} succeeded`;
  const header = `${icon} ${theme.fg("toolTitle", theme.bold("subagents "))}${theme.fg("accent", status)}`;
  const total = emptyUsage();
  for (const { usage } of runs) {
    addUsage(total, usage);
    total.turns += usage.turns;
  }
  const totalText = formatUsageStats(total);

  // Expanded while runs are pending too, so their dispatch (task, model, scope) can be read.
  if (expanded) {
    const container = new Container();
    container.addChild(new Text(header, 0, 0));
    for (const run of runs) {
      container.addChild(new Spacer(1));
      addExpandedRun(container, run, theme);
    }
    if (!pending && totalText) {
      container.addChild(new Spacer(1));
      container.addChild(new Text(theme.fg("dim", `Total: ${totalText}`), 0, 0));
    }
    return container;
  }

  let text = header;
  for (const run of runs) text += `\n\n${collapsedRun(run, theme, COLLAPSED_ITEMS_PER_RUN)}`;
  if (!pending && totalText) text += `\n\n${theme.fg("dim", `Total: ${totalText}`)}`;
  text += `\n${expandHint(theme, hints)}`;
  return new Text(text, 0, 0);
}
