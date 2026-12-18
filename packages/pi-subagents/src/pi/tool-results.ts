import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { errorPayload } from "../generated/errors.ts";
import { escapeControls } from "../generated/terminal-text.ts";
import type { SubagentDetails } from "./report.ts";

/** Keep per-session diagnostics in request order, including when every requested id is unknown. */
export function sessionResult(
  text: string,
  details: SubagentDetails,
  structuredContent: JsonObject,
  unknownIds: readonly string[],
): AgentToolResult<SubagentDetails> {
  if (unknownIds.length === 0)
    return { content: [{ type: "text", text }], details, structuredContent };
  const single = unknownIds.length === 1;
  return {
    isError: true,
    content: [{ type: "text", text }],
    details,
    // The code, message and JSON facts make a JSON object; errorPayload only types the facts as unknown.
    structuredContent: errorPayload(
      single ? "UNKNOWN_SESSION" : "BATCH_FAILED",
      single
        ? `Unknown subagent session "${unknownIds[0]}".`
        : `Unknown subagent sessions: ${unknownIds.join(", ")}.`,
      structuredContent,
    ) as JsonObject,
  };
}

/** Render the single text block when there is no run card. */
export function textResult(
  content: AgentToolResult<SubagentDetails>["content"],
  theme: Theme,
): Component {
  const first = content[0];
  return new Text(
    theme.fg(
      "toolOutput",
      first?.type === "text" && first.text ? escapeControls(first.text) : "(no output)",
    ),
    0,
    0,
  );
}
