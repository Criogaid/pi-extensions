/** A run: one task sent to one subagent session, and what is known of it while it is live. */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { RunErrorCode } from "./errors.ts";
import type { SessionSpec } from "./spec.ts";
import type { UsageStats } from "./usage.ts";

export type RunStatus = "queued" | "running" | "done" | "failed" | "aborted";

export type DisplayItem =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; args: Record<string, unknown> };

/** A tool call while its run lives: when it ran and the end of its output. Not kept in the run record. */
interface ToolProgress {
  startedAt: number;
  /** Absent while it runs. */
  endedAt?: number;
  isError?: boolean;
  /** The end of its output: partial while it runs. */
  output: string;
}

/** One task sent to one subagent session. Plain data: it travels in tool details and custom messages. */
export interface RunRecord {
  dispatchId?: string;
  session: string;
  name: string;
  task: string;
  status: RunStatus;
  /** The agent its session was started as. */
  agent?: string;
  /** When it started running, in ms since the epoch; absent while queued. */
  startedAt?: number;
  // The session's scope it was dispatched with, shown on its expanded card.
  model?: string;
  thinking?: ThinkingLevel;
  /** Dispatch scope fields are absent in results saved before scope display was added. */
  cwd?: string;
  role?: string;
  tools?: string[];
  items: DisplayItem[];
  output: string;
  error?: string;
  errorCode?: RunErrorCode;
  usage: UsageStats;
}

export interface ActiveRun {
  run: RunRecord & Pick<SessionSpec, "tools" | "cwd">;
  controller: AbortController;
  /** Instructions given before the run's session was open, handed to it once it is. */
  steering: string[];
  /** Settles after every scheduled SDK input hook for the run. */
  steeringTail?: Promise<unknown>;
  /** Progress of its tool calls by id, for a peek while it runs. */
  tools: Map<string, ToolProgress>;
  /** When its session last emitted any event, so a peek can tell a stall from slow work. */
  lastEventAt?: number;
}

export function isFinished(run: RunRecord): boolean {
  return run.status === "done" || run.status === "failed" || run.status === "aborted";
}
