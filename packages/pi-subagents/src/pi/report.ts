/** Model-facing text and structured projections: finished-run reports, session lists, and live-run progress. */

import type { JsonObject } from "@earendil-works/pi-ai";
import { CONTROL_TOOL, SUBAGENT_TOOL } from "./names.ts";
import { saveFullOutput } from "../core/full-output.ts";
import { formatTokens } from "./render/cards.ts";
import {
  type ActiveRun,
  lostMemoryHistoryMessage,
  MAX_CONCURRENT_RUNS,
  type RunRecord,
  type SubagentRegistry,
} from "./runner.ts";

const PER_RUN_OUTPUT_CAP = 50 * 1024;
export const PEEK_ACTIVITY_COUNT = 10;
/** A running run with no session event for this long is called quiet in a peek. */
const QUIET_AFTER_MS = 15_000;
const PEEK_TEXT_CHARS = 300;
/** A finished tool's output in a peek; a running one shows all that is kept of it. */
const PEEK_FINISHED_OUTPUT_CHARS = 300;
const COMPACT_ACTIVITY_CHARS = 80;
const INLINE_ERROR_MAX_BYTES = 240;
const LINE_SPLIT = /\r\n|[\r\n\u2028\u2029]/;

/** Collapse CR, LF, Unicode line separators, and whitespace runs into single spaces on one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function preview(text: string, max: number): string {
  const line = oneLine(text);
  if (line.length <= max) return line;
  // Cut only between complete UTF-16 characters.
  const last = line.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${line.slice(0, end)}...`;
}

/** Cut UTF-8 text to at most `maxBytes` on whole Unicode code points so surrogate pairs stay intact. */
function sliceUtf8(text: string, maxBytes: number): { text: string; omittedBytes: number } {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= maxBytes) return { text, omittedBytes: 0 };
  let size = 0;
  let end = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (size + charBytes > maxBytes) break;
    size += charBytes;
    end += char.length;
  }
  return { text: text.slice(0, end), omittedBytes: total - size };
}

function truncationNotice(omittedBytes: number, session: string, fullPath?: string): string {
  const full = fullPath ? ` Full output: ${fullPath}.` : "";
  return `[Output truncated: ${omittedBytes} bytes omitted.${full} Continue session ${oneLine(session)} to ask about it.]`;
}

/** Keep the opening of the output, which carries the answer, and save the whole text to a file. */
function truncateOutput(output: string, session: string, maxBytes = PER_RUN_OUTPUT_CAP): string {
  const { text, omittedBytes } = sliceUtf8(output, maxBytes);
  if (omittedBytes === 0) return text;
  return `${text}\n\n${truncationNotice(omittedBytes, session, saveFullOutput(session, output))}`;
}

function sessionTag(session: string, dispatchId?: string): string {
  return dispatchId
    ? `session ${oneLine(session)}, dispatchId ${oneLine(dispatchId)}`
    : `session ${oneLine(session)}`;
}

/** Automatic follow-up summary of finished runs. */
export function report(runs: readonly RunRecord[]): string {
  return runs
    .map((run) => {
      // A stopped or failed run's output is what it last said before it stopped, not a result.
      const output =
        run.output && run.status !== "done"
          ? `Last text before it stopped (not a final result):\n${run.output}`
          : run.output;
      const body =
        [run.error && `Error: ${run.error}`, output].filter(Boolean).join("\n\n") || "(no output)";
      return `### ${oneLine(run.name)} (${sessionTag(run.session, run.dispatchId)}): ${run.status}\n\n${truncateOutput(body, run.session)}`;
    })
    .join("\n\n---\n\n");
}

function formatDuration(ms: number): string {
  const seconds = Math.round(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** The end of a text, cut at code points and marked when cut. */
function tail(text: string): string {
  const chars = [...text.trim()];
  const max = PEEK_FINISHED_OUTPUT_CHARS;
  return chars.length > max ? `...${chars.slice(-max).join("")}` : chars.join("");
}

function runFacts(active: ActiveRun, now: number, includeContext: boolean): string[] {
  const { run } = active;
  const facts: string[] = [run.status];
  if (run.startedAt !== undefined) facts.push(`for ${formatDuration(now - run.startedAt)}`);
  // A run quiet for a while is slow work or a stall; a tool still running tells which.
  if (
    run.status === "running" &&
    active.lastEventAt !== undefined &&
    now - active.lastEventAt >= QUIET_AFTER_MS
  )
    facts.push(`quiet for ${formatDuration(now - active.lastEventAt)}`);
  if (run.usage.turns) facts.push(`${run.usage.turns} turn${run.usage.turns > 1 ? "s" : ""}`);
  if (includeContext && run.usage.contextTokens)
    facts.push(`context ${formatTokens(run.usage.contextTokens)} tokens`);
  return facts;
}

function toolCallState(progress: ReturnType<ActiveRun["tools"]["get"]>, now: number): string {
  if (!progress) return "not started";
  if (progress.endedAt === undefined)
    return `running for ${formatDuration(now - progress.startedAt)}`;
  return `${progress.isError ? "failed" : "done"} in ${formatDuration(progress.endedAt - progress.startedAt)}`;
}

function compactActivity(active: ActiveRun, now: number): string | undefined {
  const { run, tools } = active;
  if (run.status === "queued")
    return `waiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once`;
  // Prefer an actively running tool call so parallel tool calls still show what is executing now.
  for (let index = run.items.length - 1; index >= 0; index--) {
    const item = run.items[index];
    if (item.type !== "toolCall") continue;
    const progress = tools.get(item.id);
    if (progress && progress.endedAt === undefined) {
      return `${item.name} ${preview(JSON.stringify(item.args), COMPACT_ACTIVITY_CHARS)} (${toolCallState(progress, now)})`;
    }
  }
  const last = run.items.at(-1);
  if (!last) return undefined;
  if (last.type === "text") return `said: ${preview(last.text, COMPACT_ACTIVITY_CHARS)}`;
  return `${last.name} ${preview(JSON.stringify(last.args), COMPACT_ACTIVITY_CHARS)} (${toolCallState(tools.get(last.id), now)})`;
}

/** Manifest status bullet for an unfinished active run in direct `wait` / `stop` output. */
export function formatActiveManifestLine(active: ActiveRun, now: number): string {
  const { run } = active;
  const facts = runFacts(active, now, false);
  if (facts[0] !== "queued") facts[0] = "running";
  const activity = compactActivity(active, now);
  return `- ${oneLine(run.name)} (${sessionTag(run.session, run.dispatchId)}) ${facts.join(", ")}${activity ? ` — ${oneLine(activity)}` : ""}`;
}

export interface DirectBodyBlock {
  readonly session: string;
  readonly dispatchId?: string;
  readonly partial: boolean;
  readonly text: string;
}

/** Format a finished run into its single-line manifest bullet and optional attributed body block. */
export function formatFinishedDirectRun(run: RunRecord): { line: string; body?: DirectBodyBlock } {
  const identity = `${oneLine(run.name)} (${sessionTag(run.session, run.dispatchId)})`;
  if (run.status !== "failed") {
    const line = `- ${identity} ${run.status}`;
    if (!run.output) return { line: `${line} (no output)` };
    return {
      line,
      body: {
        session: run.session,
        dispatchId: run.dispatchId,
        partial: run.status === "aborted",
        text: truncateOutput(run.output, run.session),
      },
    };
  }

  // Failed run: error and partial output share the 50 KiB per-run UTF-8 cap.
  const rawError = run.error ?? "Run failed.";
  const inlineError =
    !LINE_SPLIT.test(rawError) && Buffer.byteLength(rawError, "utf8") <= INLINE_ERROR_MAX_BYTES;
  if (inlineError) {
    const summary = oneLine(rawError);
    const line = `- ${identity} failed — Error: ${summary}`;
    if (!run.output) return { line };
    const remaining = Math.max(0, PER_RUN_OUTPUT_CAP - Buffer.byteLength(rawError, "utf8"));
    return {
      line,
      body: {
        session: run.session,
        dispatchId: run.dispatchId,
        partial: true,
        text: truncateOutput(run.output, run.session, remaining),
      },
    };
  }

  const line = `- ${identity} failed — Error: ${preview(rawError, 200)}`;
  const combined = run.output ? `Error: ${rawError}\n\n${run.output}` : `Error: ${rawError}`;
  return {
    line,
    body: {
      session: run.session,
      dispatchId: run.dispatchId,
      partial: Boolean(run.output),
      text: truncateOutput(combined, run.session, PER_RUN_OUTPUT_CAP),
    },
  };
}

function buildOutputHeading(body: DirectBodyBlock, suffix?: number): string {
  const id = body.dispatchId
    ? `${oneLine(body.session)} ${oneLine(body.dispatchId)}`
    : oneLine(body.session);
  const partial = body.partial ? " — partial, not final" : "";
  const tag = suffix === undefined ? "" : ` #${suffix}`;
  return `[output ${id}${partial}${tag}]`;
}

/**
 * Render attributed `[output ...]` blocks. If any displayed body line (trimmed, across CRLF and Unicode
 * line separators) matches `[output ...]`, pick the smallest positive `#N` suffix absent from all bodies
 * so original body text remains verbatim without delimiter spoofing.
 */
export function renderAttributedBodies(bodies: readonly DirectBodyBlock[]): string {
  if (bodies.length === 0) return "";
  const headings = new Set<string>();
  for (const body of bodies) {
    for (const line of body.text.split(LINE_SPLIT)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[output ") && trimmed.endsWith("]")) headings.add(trimmed);
    }
  }
  let suffix: number | undefined;
  while (bodies.some((body) => headings.has(buildOutputHeading(body, suffix)))) {
    suffix = (suffix ?? 0) + 1;
  }
  return bodies.map((body) => `${buildOutputHeading(body, suffix)}\n${body.text}`).join("\n\n");
}

/** Project a settled or active `RunRecord` into its CodeMode `wait`/`stop` `runs[]` item. */
export function projectWaitRun(run: RunRecord): JsonObject {
  const item: JsonObject = {
    ...(run.dispatchId ? { dispatchId: run.dispatchId } : {}),
    session: run.session,
    name: run.name,
    status: run.status,
  };
  const markTruncated = (full: string) => {
    item.truncated = true;
    const path = saveFullOutput(run.session, full);
    if (path) item.fullOutputPath = path;
  };
  if (run.status === "done") {
    const { text, omittedBytes } = sliceUtf8(run.output, PER_RUN_OUTPUT_CAP);
    item.output = text;
    if (omittedBytes > 0) markTruncated(run.output);
    return item;
  }
  if (run.status === "failed") {
    const rawMessage = run.error ?? "Run failed.";
    const messageSlice = sliceUtf8(rawMessage, PER_RUN_OUTPUT_CAP);
    item.error = run.errorCode ?? "RUN_FAILED";
    item.message = messageSlice.text;
    let truncated = messageSlice.omittedBytes > 0;
    if (run.output) {
      const remaining = Math.max(
        0,
        PER_RUN_OUTPUT_CAP - Buffer.byteLength(messageSlice.text, "utf8"),
      );
      const partialSlice = sliceUtf8(run.output, remaining);
      item.partialOutput = partialSlice.text;
      if (partialSlice.omittedBytes > 0) truncated = true;
    }
    if (truncated)
      markTruncated(run.output ? `Error: ${rawMessage}\n\n${run.output}` : `Error: ${rawMessage}`);
    return item;
  }
  if (run.status === "aborted" && run.output) {
    const { text, omittedBytes } = sliceUtf8(run.output, PER_RUN_OUTPUT_CAP);
    item.partialOutput = text;
    if (omittedBytes > 0) markTruncated(run.output);
  }
  return item;
}

/**
 * Model-facing progress of a live run: its recent text and tool calls, each call with its state, duration
 * and output so far, so the main agent can tell work in progress from a stall or a drift.
 */
function progressReport(active: ActiveRun, limit: number, now: number): string {
  const { run } = active;
  const facts = runFacts(active, now, true);
  const lines = [
    `### ${oneLine(run.name)} (${sessionTag(run.session, run.dispatchId)}): ${facts.join(", ")}`,
    "",
    `Task: ${preview(run.task, PEEK_TEXT_CHARS)}`,
  ];
  if (run.status === "queued")
    lines.push("", `Waiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once.`);
  const items = run.items.slice(-limit);
  if (items.length === 0) return lines.join("\n");
  lines.push("", `Recent activity (last ${items.length} of ${run.items.length}, oldest first):`);
  for (const item of items) {
    if (item.type === "text") {
      lines.push(`- said: ${preview(item.text, PEEK_TEXT_CHARS)}`);
      continue;
    }
    const progress = active.tools.get(item.id);
    lines.push(
      `- ${item.name} ${preview(JSON.stringify(item.args), PEEK_TEXT_CHARS)}: ${toolCallState(progress, now)}`,
    );
    const output = progress?.endedAt === undefined ? progress?.output : tail(progress.output);
    if (output?.trim())
      lines.push(
        ...output
          .trim()
          .split("\n")
          .map((line) => `    ${line}`),
      );
  }
  return lines.join("\n");
}

function projectLivePeek(active: ActiveRun, limit: number, now: number): JsonObject {
  const { run } = active;
  const items = run.items.slice(-limit);
  const activity: JsonObject[] = items.map((item) => {
    if (item.type === "text") {
      return { type: "text", text: preview(item.text, PEEK_TEXT_CHARS) };
    }
    const progress = active.tools.get(item.id);
    const argsPreview = preview(JSON.stringify(item.args), PEEK_TEXT_CHARS);
    if (!progress) {
      return {
        type: "tool",
        name: item.name,
        status: "not_started",
        ...(argsPreview ? { argsPreview } : {}),
      };
    }
    const ended = progress.endedAt !== undefined;
    const status = !ended ? "running" : progress.isError ? "failed" : "done";
    const durationMs = Math.max(0, (progress.endedAt ?? now) - progress.startedAt);
    const rawOutput = ended ? tail(progress.output) : progress.output.trim();
    const entry: JsonObject = {
      type: "tool",
      name: item.name,
      status,
      durationMs,
    };
    if (argsPreview) entry.argsPreview = argsPreview;
    if (rawOutput) entry.output = rawOutput;
    return entry;
  });

  const entry: JsonObject = {
    ...(run.dispatchId ? { dispatchId: run.dispatchId } : {}),
    session: run.session,
    name: run.name,
    status: run.status,
    task: preview(run.task, PEEK_TEXT_CHARS),
    activity,
  };
  if (run.startedAt !== undefined) entry.durationMs = Math.max(0, now - run.startedAt);
  if (
    run.status === "running" &&
    active.lastEventAt !== undefined &&
    now - active.lastEventAt >= QUIET_AFTER_MS
  ) {
    entry.quietMs = now - active.lastEventAt;
  }
  if (run.usage.turns > 0) entry.turns = run.usage.turns;
  if (run.usage.contextTokens > 0) entry.contextTokens = run.usage.contextTokens;
  if (run.items.length > items.length) entry.omittedActivity = run.items.length - items.length;
  return entry;
}

/** One section per unique requested session in request order, with structured items and result-card runs. */
export function peekSections(
  registry: SubagentRegistry,
  ids: readonly string[],
  limit: number,
  now: number,
) {
  const uniqueIds = [...new Set(ids)];
  const runs: RunRecord[] = [];
  const diagnostics: string[] = [];
  const structuredRuns: JsonObject[] = [];
  let validCount = 0;
  let specsById: Map<string, ReturnType<SubagentRegistry["specs"]>[number]> | undefined;
  const findSpec = (id: string) => {
    specsById ??= new Map(registry.specs().map((spec) => [spec.id, spec]));
    return specsById.get(id);
  };

  const sections = uniqueIds.map((id) => {
    const active = registry.activeRun(id);
    if (active) {
      validCount++;
      runs.push(active.run);
      structuredRuns.push(projectLivePeek(active, limit, now));
      return progressReport(active, limit, now);
    }
    const last = registry.lastRun(id);
    if (!last) {
      const spec = findSpec(id);
      if (!spec) {
        const diagnostic = `session ${oneLine(id)}: no such session`;
        diagnostics.push(diagnostic);
        structuredRuns.push({
          session: id,
          error: "UNKNOWN_SESSION",
          message: `Unknown subagent session "${id}".`,
        });
        return `### ${diagnostic}`;
      }
      validCount++;
      const lostHistory = lostMemoryHistoryMessage(spec);
      const nextStep = lostHistory ?? `Continue this session with ${SUBAGENT_TOOL}.`;
      const idleEntry: JsonObject = {
        session: id,
        name: spec.name,
        status: "idle",
      };
      if (lostHistory) idleEntry.diagnostic = lostHistory;
      structuredRuns.push(idleEntry);
      return `### ${oneLine(spec.name)} (session ${oneLine(id)}): idle

No run activity is available. ${nextStep}`;
    }
    validCount++;
    structuredRuns.push({
      ...(last.record.dispatchId ? { dispatchId: last.record.dispatchId } : {}),
      session: id,
      name: last.record.name,
      status: last.record.status,
    });
    return `### ${oneLine(last.record.name)} (${sessionTag(id, last.record.dispatchId)}): ${last.record.status}

Finished. Its result arrives as a follow-up message, or ${CONTROL_TOOL} wait returns it.`;
  });
  const allFailed = uniqueIds.length > 0 && validCount === 0;
  return { sections, runs, diagnostics, structuredRuns, uniqueIds, allFailed };
}

function formatSessionListEntry(
  registry: SubagentRegistry,
  spec: ReturnType<SubagentRegistry["specs"]>[number],
) {
  const active = registry.activeRun(spec.id);
  const activeStatus = active ? (active.run.status === "queued" ? "queued" : "running") : undefined;
  const last = registry.lastRun(spec.id);
  const ran = last?.ranMs;
  const lastFacts = last && [
    last.record.status,
    last.record.dispatchId && `dispatchId ${oneLine(last.record.dispatchId)}`,
    ran !== undefined && formatDuration(ran),
    last.record.usage.cost.total > 0 && `$${last.record.usage.cost.total.toFixed(2)}`,
  ];
  const status = activeStatus
    ? active?.run.dispatchId
      ? `${activeStatus} (dispatchId ${oneLine(active.run.dispatchId)})`
      : activeStatus
    : lastFacts
      ? `idle (last: ${lastFacts.filter(Boolean).join(", ")})`
      : "idle";
  const scope = [
    spec.agent && `agent ${oneLine(spec.agent)}`,
    spec.model && oneLine(spec.model),
    spec.thinking,
    `${spec.tools.length} tools`,
    spec.role && "role",
  ].filter(Boolean);
  const run = active?.run ?? last?.record;
  const taskPreview = run ? preview(run.task, 80) : undefined;
  const task = taskPreview !== undefined ? ` — ${taskPreview}` : "";
  const line = `- ${oneLine(spec.id)} ${oneLine(spec.name)}: ${status} [${scope.join(", ")}]${task}`;

  const item: JsonObject = {
    session: spec.id,
    name: spec.name,
    status: activeStatus ?? "idle",
    toolCount: spec.tools.length,
  };
  if (active?.run.dispatchId) item.dispatchId = active.run.dispatchId;
  if (spec.agent !== undefined) item.agent = spec.agent;
  if (spec.model !== undefined) item.model = spec.model;
  if (spec.thinking !== undefined) item.thinking = spec.thinking;
  if (taskPreview !== undefined) item.task = taskPreview;
  if (!active && last) {
    const lastEntry: JsonObject = {
      ...(last.record.dispatchId ? { dispatchId: last.record.dispatchId } : {}),
      status: last.record.status,
    };
    if (ran !== undefined) lastEntry.durationMs = ran;
    if (last.record.usage.cost.total > 0) lastEntry.cost = last.record.usage.cost.total;
    item.last = lastEntry;
  }
  return { line, item };
}

/** Session list lines and structured session records, preserving explicit request order and reporting unknown IDs. */
export function listSessions(registry: SubagentRegistry, sessions?: readonly string[]) {
  const allSpecs = registry.specs();
  const uniqueIds = sessions ? [...new Set(sessions)] : allSpecs.map((spec) => spec.id);
  const specsById = new Map(allSpecs.map((spec) => [spec.id, spec]));
  const lines: string[] = [];
  const structuredSessions: JsonObject[] = [];
  let validCount = 0;

  for (const id of uniqueIds) {
    const spec = specsById.get(id);
    if (!spec) {
      lines.push(`- session ${oneLine(id)}: no such session`);
      structuredSessions.push({
        session: id,
        error: "UNKNOWN_SESSION",
        message: `Unknown subagent session "${id}".`,
      });
      continue;
    }
    validCount++;
    const { line, item } = formatSessionListEntry(registry, spec);
    lines.push(line);
    structuredSessions.push(item);
  }

  return {
    lines,
    structuredSessions,
    uniqueIds,
    allFailed: uniqueIds.length > 0 && validCount === 0,
  };
}

/** What a tool result carries for the UI: the runs it is about, copied so later changes do not reach it. */
export interface SubagentDetails {
  runs: RunRecord[];
  diagnostics?: string[];
}

export function snapshot(runs: RunRecord[], diagnostics?: string[]): SubagentDetails {
  return { runs: structuredClone(runs), ...(diagnostics?.length && { diagnostics }) };
}
