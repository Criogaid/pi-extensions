/**
 * `wait` and `stop` of `subagent_control`: select runs (default: all active, plus undelivered finished runs
 * for `wait`) and register the wait before stopping them. A timeout, `until: "any"`, or an abort of the call
 * ends only the wait.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { Delivery, WaitMode } from "./delivery.ts";
import { SUBAGENT_TOOL } from "./names.ts";
import {
  type DirectBodyBlock,
  formatActiveManifestLine,
  formatFinishedDirectRun,
  projectWaitRun,
  renderAttributedBodies,
  type SubagentDetails,
  snapshot,
} from "./report.ts";
import { oneLine } from "../core/text.ts";
import type { ActiveRun, RunRecord } from "./run.ts";
import type { SubagentRegistry } from "./runner.ts";
import { lostMemoryHistoryMessage } from "./session.ts";
import type { SessionSpec } from "./spec.ts";

type RequestedSlot =
  | { readonly kind: "target"; readonly target: ActiveRun | RunRecord }
  | {
      readonly kind: "no_run";
      readonly session: string;
      readonly spec: SessionSpec;
      readonly message: string;
    }
  | { readonly kind: "unknown"; readonly session: string; readonly message: string };

function formatWaitHeader(
  action: "wait" | "stop",
  reason: "complete" | "any" | "timeout" | "interrupted",
  timeout: number | undefined,
  pendingCount: number,
): string {
  if (reason === "complete") return action;
  if (reason === "any") return `${action} (any)`;
  if (reason === "timeout") {
    const waited = timeout === undefined ? "" : `Waited ${timeout}s; `;
    return `${action} (timeout: ${waited}${pendingCount} run(s) are still running in the background)`;
  }
  return `${action} (interrupted: Stopped waiting; ${pendingCount} run(s) continue in the background)`;
}

export async function waitOrStop(
  registry: SubagentRegistry,
  delivery: Delivery,
  action: "wait" | "stop",
  sessions: readonly string[] | undefined,
  timeout: number | undefined,
  until: WaitMode | undefined,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<SubagentDetails>> {
  let slots: RequestedSlot[];
  if (sessions === undefined) {
    const targets =
      action === "wait"
        ? [...delivery.pendingRuns(), ...registry.activeRuns()]
        : registry.activeRuns();
    if (targets.length === 0) {
      return {
        content: [{ type: "text", text: "No running subagents." }],
        details: { runs: [] },
        structuredContent: { runs: [] },
      };
    }
    slots = targets.map((target) => ({ kind: "target", target }));
  } else {
    const uniqueIds = [...new Set(sessions)];
    if (uniqueIds.length === 0) {
      return {
        content: [{ type: "text", text: "No matching subagent sessions." }],
        details: { runs: [] },
        structuredContent: { runs: [] },
      };
    }
    const specsById = new Map(registry.specs().map((spec) => [spec.id, spec]));
    slots = uniqueIds.map((id): RequestedSlot => {
      const target = registry.activeRun(id) ?? registry.lastRun(id)?.record;
      if (target) return { kind: "target", target };
      const spec = specsById.get(id);
      if (spec) {
        const message =
          lostMemoryHistoryMessage(spec) ??
          `Subagent session "${id}" has no run. Start one with ${SUBAGENT_TOOL}.`;
        return { kind: "no_run", session: id, spec, message };
      }
      return { kind: "unknown", session: id, message: `Unknown subagent session "${id}".` };
    });
  }

  const unknownIds = slots.flatMap((slot) =>
    slot.kind === "unknown" ? [oneLine(slot.session)] : [],
  );
  const noRunDiagnostics = slots.flatMap((slot) =>
    slot.kind === "no_run" ? [`session ${oneLine(slot.session)}: no run`] : [],
  );
  const diagnostics = [
    ...(unknownIds.length > 0 ? [`No such session: ${unknownIds.join(", ")}.`] : []),
    ...noRunDiagnostics,
  ];

  const targets = slots.flatMap((slot) => (slot.kind === "target" ? [slot.target] : []));
  const mode: WaitMode = action === "wait" ? (until ?? "all") : "all";
  const waiting = delivery.awaitRuns(targets, timeout, signal, mode);
  if (action === "stop") {
    for (const target of targets) if ("run" in target) target.controller.abort();
  }
  const outcome = await waiting;
  const { finished, unfinished } = outcome;
  const finishedSet = new Set<RunRecord>(finished);
  const unfinishedSet = new Set<ActiveRun>(unfinished);
  const now = Date.now();

  const manifestLines: string[] = [
    formatWaitHeader(action, outcome.reason, timeout, unfinished.length),
  ];
  const bodies: DirectBodyBlock[] = [];
  const structuredRuns: JsonObject[] = [];

  for (const slot of slots) {
    if (slot.kind === "unknown") {
      manifestLines.push(`- session ${oneLine(slot.session)}: no such session`);
      structuredRuns.push({
        session: slot.session,
        error: "UNKNOWN_SESSION",
        message: slot.message,
      });
      continue;
    }
    if (slot.kind === "no_run") {
      manifestLines.push(
        `- ${oneLine(slot.spec.name)} (session ${oneLine(slot.session)}): no run — ${oneLine(slot.message)}`,
      );
      structuredRuns.push({ session: slot.session, error: "NO_RUN", message: slot.message });
      continue;
    }
    const { target } = slot;
    const record = "run" in target ? target.run : target;
    if (finishedSet.has(record)) {
      const formatted = formatFinishedDirectRun(record);
      manifestLines.push(formatted.line);
      if (formatted.body) bodies.push(formatted.body);
      structuredRuns.push(projectWaitRun(record));
    } else if ("run" in target && unfinishedSet.has(target)) {
      manifestLines.push(formatActiveManifestLine(target, now));
      structuredRuns.push({
        ...(target.run.dispatchId ? { dispatchId: target.run.dispatchId } : {}),
        session: target.run.session,
        name: target.run.name,
        status: target.run.status === "queued" ? "queued" : "running",
      });
    }
    // Targets in neither set were previously delivered and intentionally skipped by `until: "any"`.
  }

  if (outcome.reason === "any" || outcome.reason === "timeout") {
    manifestLines.push(
      "Continue independent work or end your turn for automatic delivery of the remaining results.",
    );
  }

  const bodySection = renderAttributedBodies(bodies);
  const text = bodySection
    ? `${manifestLines.join("\n")}\n\n${bodySection}`
    : manifestLines.join("\n");
  const structuredContent: JsonObject = {
    ...(outcome.reason !== "complete" ? { reason: outcome.reason } : {}),
    runs: structuredRuns,
  };

  if (targets.length === 0) {
    const [only] = slots;
    const single = slots.length === 1 && only.kind !== "target" ? only : undefined;
    structuredContent.error = !single
      ? "BATCH_FAILED"
      : single.kind === "unknown"
        ? "UNKNOWN_SESSION"
        : "NO_RUN";
    structuredContent.message = slots
      .flatMap((slot) => (slot.kind === "target" ? [] : [slot.message]))
      .join(" ");
  }
  return {
    content: [{ type: "text", text }],
    details: snapshot(finished, diagnostics),
    structuredContent,
    ...(targets.length ? { usage: outcome.usage } : { isError: true }),
  };
}
