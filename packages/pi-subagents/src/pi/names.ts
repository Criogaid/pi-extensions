import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** Every key this extension claims in Pi's shared namespaces, kept apart from pi-todos (`pi-todos*`). */
export const SUBAGENT_TOOL = "subagent";
export const CONTROL_TOOL = "subagent_control";
export const OWN_TOOLS = [SUBAGENT_TOOL, CONTROL_TOOL] as const;

/** Widget and footer-status key. */
export const UI_KEY = "pi-subagent";
/** Custom message carrying a finished background run back to the main agent. */
export const RESULT_MESSAGE_TYPE = "pi-subagent-result";
/** Custom entry recording a subagent session in the parent session, so it can be reopened after restart. */
export const SESSION_ENTRY_TYPE = "pi-subagent-session";
/** The main agent's system prompt section listing the models the user set up for subagents. */
export const MODELS_SECTION = "subagent_models";
/** The package's skill for the main agent; subagents, which cannot dispatch subagents, do not get it. */
export const WORKFLOW_SKILL = "subagent-workflows";

/** Thinking levels a run or a config may ask for. Not a key: Pi exports the type only, so the values live here. */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ThinkingLevel[];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return THINKING_LEVELS.some((level) => level === value);
}
