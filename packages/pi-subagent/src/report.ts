/** Model-facing text: finished-run reports and live-run progress. */

import { CONTROL_TOOL, SUBAGENT_TOOL } from "./names.js";
import { formatTokens } from "./render.js";
import {
	type ActiveRun,
	lostMemoryHistoryMessage,
	MAX_CONCURRENT_RUNS,
	type RunRecord,
	type SubagentRegistry,
} from "./runner.js";

const PER_RUN_OUTPUT_CAP = 50 * 1024;
export const PEEK_ACTIVITY_COUNT = 10;
/** A running run with no session event for this long is called quiet in a peek. */
const QUIET_AFTER_MS = 15_000;
const PEEK_TEXT_CHARS = 300;
/** A finished tool's output in a peek; a running one shows all that is kept of it. */
const PEEK_FINISHED_OUTPUT_CHARS = 300;
const COMPACT_ACTIVITY_CHARS = 80;

export function preview(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max)}...` : line;
}

function truncateOutput(output: string, session: string): string {
	const bytes = Buffer.byteLength(output, "utf8");
	if (bytes <= PER_RUN_OUTPUT_CAP) return output;
	// Whole code points only, so no surrogate pair is split.
	let size = 0;
	let end = 0;
	for (const char of output) {
		size += Buffer.byteLength(char, "utf8");
		if (size > PER_RUN_OUTPUT_CAP) break;
		end += char.length;
	}
	const truncated = output.slice(0, end);
	return `${truncated}\n\n[Output truncated: ${bytes - Buffer.byteLength(truncated, "utf8")} bytes omitted. Continue session ${session} to ask for the rest.]`;
}

/** Model-facing summary of finished runs. */
export function report(runs: RunRecord[]): string {
	return runs
		.map((run) => {
			// A stopped or failed run's output is what it last said before it stopped, not a result.
			const output =
				run.output && run.status !== "done"
					? `Last text before it stopped (not a final result):\n${run.output}`
					: run.output;
			const body = [run.error && `Error: ${run.error}`, output].filter(Boolean).join("\n\n") || "(no output)";
			return `### ${run.name} (session ${run.session}): ${run.status}\n\n${truncateOutput(body, run.session)}`;
		})
		.join("\n\n---\n\n");
}

/** The results of the runs that finished, if any, then a note on those that did not. */
export function reportWithNote(finished: RunRecord[], note: string): string {
	return finished.length ? `${report(finished)}\n\n---\n\n${note}` : note;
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
	if (run.startedAt) facts.push(`for ${formatDuration(now - run.startedAt)}`);
	// A run quiet for a while is slow work or a stall; a tool still running tells which.
	if (run.status === "running" && active.lastEventAt && now - active.lastEventAt >= QUIET_AFTER_MS)
		facts.push(`quiet for ${formatDuration(now - active.lastEventAt)}`);
	if (run.usage.turns) facts.push(`${run.usage.turns} turn${run.usage.turns > 1 ? "s" : ""}`);
	if (includeContext && run.usage.contextTokens) facts.push(`context ${formatTokens(run.usage.contextTokens)} tokens`);
	return facts;
}

function toolCallState(progress: ReturnType<ActiveRun["tools"]["get"]>, now: number): string {
	if (!progress) return "not started";
	if (progress.endedAt === undefined) return `running for ${formatDuration(now - progress.startedAt)}`;
	return `${progress.isError ? "failed" : "done"} in ${formatDuration(progress.endedAt - progress.startedAt)}`;
}

function compactActivity(active: ActiveRun, now: number): string | undefined {
	const { run, tools } = active;
	if (run.status === "queued") return `waiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once`;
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

/** One compact progress line per still-running run, so a partial wait needs no follow-up peek. */
export function unfinishedLines(unfinished: readonly ActiveRun[], now: number): string[] {
	return unfinished.map((active) => {
		const { run } = active;
		const facts = runFacts(active, now, false);
		const activity = compactActivity(active, now);
		return `- ${run.name} (session ${run.session}): ${facts.join(", ")}${activity ? ` — ${activity}` : ""}`;
	});
}

/**
 * Model-facing progress of a live run: its recent text and tool calls, each call with its state, duration
 * and output so far, so the main agent can tell work in progress from a stall or a drift.
 */
function progressReport(active: ActiveRun, limit: number, now: number): string {
	const { run } = active;
	const facts = runFacts(active, now, true);
	const lines = [
		`### ${run.name} (session ${run.session}): ${facts.join(", ")}`,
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

/** One section per requested session, with active runs and diagnostics for the result card. */
export function peekSections(registry: SubagentRegistry, ids: string[], limit: number, now: number) {
	const runs: RunRecord[] = [];
	const diagnostics: string[] = [];
	const sections = ids.map((id) => {
		const active = registry.activeRun(id);
		if (active) {
			runs.push(active.run);
			return progressReport(active, limit, now);
		}
		const last = registry.lastRun(id);
		if (!last) {
			const spec = registry.specs().find((spec) => spec.id === id);
			if (!spec) {
				const diagnostic = `session ${id}: no such session`;
				diagnostics.push(diagnostic);
				return `### ${diagnostic}`;
			}
			const nextStep = lostMemoryHistoryMessage(spec) ?? `Continue this session with ${SUBAGENT_TOOL}.`;
			return `### ${spec.name} (session ${id}): idle

No run activity is available. ${nextStep}`;
		}
		return `### ${last.record.name} (session ${id}): ${last.record.status}

Finished. Its result arrives as a follow-up message, or ${CONTROL_TOOL} wait returns it.`;
	});
	return { sections, runs, diagnostics };
}

/** One line per session, optionally only the named ones: status, scope and last task. */
export function listLines(registry: SubagentRegistry, sessions?: string[]): string[] {
	return registry
		.specs()
		.filter((spec) => !sessions || sessions.includes(spec.id))
		.map((spec) => {
			const active = registry.activeRun(spec.id);
			const last = registry.lastRun(spec.id);
			const ran = last?.ranMs;
			const lastFacts = last && [
				last.record.status,
				ran !== undefined && formatDuration(ran),
				last.record.usage.cost.total > 0 && `$${last.record.usage.cost.total.toFixed(2)}`,
			];
			const status = active
				? active.run.status
				: lastFacts
					? `idle (last: ${lastFacts.filter(Boolean).join(", ")})`
					: "idle";
			const scope = [
				spec.agent && `agent ${spec.agent}`,
				spec.model,
				spec.thinking,
				`${spec.tools.length} tools`,
				spec.role && "role",
			].filter(Boolean);
			const run = active?.run ?? last?.record;
			const task = run ? ` — ${preview(run.task, 80)}` : "";
			return `- ${spec.id} ${spec.name}: ${status} [${scope.join(", ")}]${task}`;
		});
}

/** What a tool result carries for the UI: the runs it is about, copied so later changes do not reach it. */
export interface SubagentDetails {
	runs: RunRecord[];
	diagnostics?: string[];
}

export function snapshot(runs: RunRecord[], diagnostics?: string[]): SubagentDetails {
	return { runs: structuredClone(runs), ...(diagnostics?.length && { diagnostics }) };
}
