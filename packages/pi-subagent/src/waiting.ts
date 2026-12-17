/**
 * `wait` and `stop` of `subagent_control`: select runs (default: all active, plus undelivered finished runs
 * for `wait`) and register the wait before stopping them. A timeout, `until: "any"`, or an abort of the call
 * ends only the wait.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Delivery, WaitMode } from "./delivery.js";
import { report, reportWithNote, type SubagentDetails, snapshot, unfinishedLines } from "./report.js";
import type { ActiveRun, RunRecord, SubagentRegistry } from "./runner.js";

export async function waitOrStop(
	registry: SubagentRegistry,
	delivery: Delivery,
	action: "wait" | "stop",
	sessions: string[] | undefined,
	timeout: number | undefined,
	until: WaitMode | undefined,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<SubagentDetails>> {
	let unknown: string[] = [];
	let targets: (ActiveRun | RunRecord)[];
	if (sessions === undefined) {
		targets = action === "wait" ? [...delivery.pendingRuns(), ...registry.activeRuns()] : registry.activeRuns();
	} else {
		const ids = new Set(sessions);
		// A mistyped id is reported, not dropped, so the caller does not think it was waited for or stopped.
		const known = new Set(registry.specs().map((spec) => spec.id));
		unknown = [...ids].filter((id) => !known.has(id));
		targets = [...ids].flatMap((id) => {
			const target = registry.activeRun(id) ?? registry.lastRun(id)?.record;
			return target ? [target] : [];
		});
	}
	const diagnostic = unknown.length ? `No such session: ${unknown.join(", ")}.` : undefined;
	const unknownNote = diagnostic ? `\n\n${diagnostic}` : "";
	if (targets.length === 0) {
		const text = sessions ? `No matching subagent sessions.${unknownNote}` : "No running subagents.";
		return { content: [{ type: "text", text }], details: { runs: [] } };
	}

	const mode: WaitMode = action === "wait" ? (until ?? "all") : "all";
	const waiting = delivery.awaitRuns(targets, timeout, signal, mode);
	if (action === "stop") {
		for (const target of targets) if ("run" in target) target.controller.abort();
	}
	const outcome = await waiting;
	const { finished, unfinished } = outcome;
	const pending = unfinished.length;
	let note = "";
	if (outcome.reason === "timeout" || outcome.reason === "any") {
		const lines = unfinishedLines(unfinished, Date.now()).join("\n");
		const waited = outcome.reason === "timeout" ? `Waited ${timeout}s; ` : "";
		note = `${waited}${pending} run(s) are still running in the background:\n${lines}\n\nContinue independent work or end your turn for automatic delivery of the remaining results.`;
	} else if (outcome.reason === "interrupted") {
		note = `Stopped waiting; ${pending} run(s) continue in the background.`;
	}
	const text =
		outcome.reason === "complete"
			? `${report(finished)}${unknownNote}`
			: reportWithNote(finished, `${note}${unknownNote}`);
	return {
		content: [{ type: "text", text }],
		details: snapshot(finished, diagnostic ? [diagnostic] : undefined),
		usage: outcome.usage,
	};
}
