/** Stable failure codes and recovery fields for plugin-handled errors. */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { errorPayload } from "../generated/errors.ts";
import type { JsonObject } from "@earendil-works/pi-ai";

export type SubagentErrorCode =
  | "AMBIGUOUS_MODEL"
  | "BATCH_FAILED"
  | "INVALID_ARGUMENTS"
  | "INVALID_CONFIG"
  | "NO_RUN"
  | "NO_RUNNING_SUBAGENTS"
  | "PATH_NOT_FOUND"
  | "SESSIONS_SHUT_DOWN"
  | "SESSION_BUSY"
  | "SESSION_UNAVAILABLE"
  | "STEER_FAILED"
  | "UNKNOWN_AGENT"
  | "UNKNOWN_MODEL"
  | "UNKNOWN_SESSION";

export type RunErrorCode =
  | "FOREIGN_MCP_TOOLS"
  | "OUTPUT_TOKEN_LIMIT"
  | "PROVIDER_ERROR"
  | "RUN_FAILED"
  | SubagentErrorCode;

export class SubagentError extends Error {
  readonly code: RunErrorCode;
  readonly facts?: JsonObject;

  constructor(code: RunErrorCode, message: string, facts?: JsonObject, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.facts = facts;
  }
}

export function errorToolResult<TDetails>(
  code: RunErrorCode,
  message: string,
  details: TDetails,
  facts?: JsonObject,
): AgentToolResult<TDetails> {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    details,
    // The code, message and JSON facts make a JSON object; errorPayload only types the facts as unknown.
    structuredContent: errorPayload(code, message, facts) as JsonObject,
  };
}
