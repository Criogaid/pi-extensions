import type { Theme } from "@earendil-works/pi-coding-agent";
import { countTasks, isUnfinished } from "../model.ts";
import type { Task, TaskStatus } from "../schema.ts";
import { sanitizeInline } from "../../generated/terminal-text.ts";

function idList(ids: readonly string[]): string {
  return ids.map((id) => `#${id}`).join(", ");
}

// Terminal text. Task fields are model-controlled, so every field is sanitized.

// Prefer glyphs that terminal fonts include. A missing one is drawn from a fallback font and can be
// larger and off-center, as U+2298 was in Cascadia Mono.
const STATUS_GLYPH: Record<TaskStatus, string> = {
  pending: "○",
  in_progress: "◐",
  completed: "✓",
  skipped: "»",
};

const STATUS_COLOR: Record<TaskStatus, "dim" | "warning" | "success"> = {
  pending: "dim",
  in_progress: "warning",
  completed: "success",
  skipped: "dim",
};

function activeFormSuffix(task: Task): string {
  return task.status === "in_progress" && task.activeForm
    ? ` (${sanitizeInline(task.activeForm)})`
    : "";
}

function ownerSuffix(task: Task): string {
  return task.owner ? ` @${sanitizeInline(task.owner)}` : "";
}

/** Why a task was skipped. `/tasks` rows omit it: they are not clipped to the width as panel rows are. */
function skipSuffix(task: Task): string {
  return task.skipReason ? ` › skipped: ${sanitizeInline(task.skipReason)}` : "";
}

function blockedSuffix(openBlockers: readonly string[]): string {
  return openBlockers.length > 0 ? ` › blocked by ${idList(openBlockers)}` : "";
}

/** `/tasks` row: indented glyph, plain text. */
export function formatCommandLine(task: Task, openBlockers: readonly string[]): string {
  const subject = sanitizeInline(task.subject);
  return `  ${STATUS_GLYPH[task.status]} #${task.id} ${subject}${activeFormSuffix(task)}${ownerSuffix(task)}${blockedSuffix(openBlockers)}`;
}

/** Plain notice naming each skipped task and its reason, one per line. */
export function formatSkipNotice(tasks: readonly Task[]): string {
  return tasks
    .map((task) => `#${task.id} ${sanitizeInline(task.subject)}${skipSuffix(task)}`)
    .join("\n");
}

/** Themed row shared by the overlay and expanded tool results. */
export function formatThemedLine(
  task: Task,
  openBlockers: readonly string[],
  theme: Theme,
): string {
  const glyph = theme.fg(STATUS_COLOR[task.status], STATUS_GLYPH[task.status]);
  const color =
    task.status === "in_progress"
      ? "accent"
      : !isUnfinished(task) || openBlockers.length > 0
        ? "muted"
        : "text";
  let subject = theme.fg(color, sanitizeInline(task.subject));
  if (task.status === "completed") subject = theme.strikethrough(subject);
  const suffix = `${activeFormSuffix(task)}${ownerSuffix(task)}${skipSuffix(task)}${blockedSuffix(openBlockers)}`;
  return `${glyph} ${theme.fg("dim", `#${task.id}`)} ${subject}${suffix ? theme.fg("muted", suffix) : ""}`;
}

/** `done/total completed · N in progress · M pending · K skipped`, omitting zero counts. */
export function formatCountsHeader(tasks: readonly Task[]): string {
  const counts = countTasks(tasks);
  const parts: string[] = [];
  if (counts.completed > 0) parts.push(`${counts.completed}/${counts.total} completed`);
  if (counts.inProgress > 0) parts.push(`${counts.inProgress} in progress`);
  if (counts.pending > 0) parts.push(`${counts.pending} pending`);
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  return parts.join(" · ");
}

/** `/tasks <id>` record: every stored field, sanitized, one labeled line each. */
export function formatTaskDetails(task: Task, openBlockers: readonly string[]): string {
  const lines = [
    `${STATUS_GLYPH[task.status]} #${task.id} ${sanitizeInline(task.subject)} [${task.status}]`,
    `  description: ${sanitizeInline(task.description)}`,
  ];
  if (task.skipReason) lines.push(`  skipReason: ${sanitizeInline(task.skipReason)}`);
  if (task.progress) lines.push(`  progress: ${sanitizeInline(task.progress)}`);
  if (task.activeForm) lines.push(`  activeForm: ${sanitizeInline(task.activeForm)}`);
  if (task.owner) lines.push(`  owner: ${sanitizeInline(task.owner)}`);
  if (task.dependsOn.length) lines.push(`  dependsOn: ${idList(task.dependsOn)}`);
  if (openBlockers.length) lines.push(`  blocked by: ${idList(openBlockers)}`);
  if (task.metadata) lines.push(`  metadata: ${sanitizeInline(JSON.stringify(task.metadata))}`);
  return lines.join("\n");
}
