/**
 * TypeBox output schemas for `subagent` and `subagent_control`.
 *
 * Tools that declare `outputSchema` resolve in CodeMode to `structuredContent` on both successful
 * calls and plugin-handled `isError: true` outcomes. Nested object schemas carry `title` identifiers
 * so `api("subagent_control")` declares each shared item type once instead of repeating inline shapes.
 */

import { Type } from "typebox";
import { THINKING_LEVELS } from "./names.ts";

import { stringEnum as literalEnum } from "./spec.ts";

const ThinkingLevelSchema = literalEnum(THINKING_LEVELS);
const AgentScopeSchema = literalEnum(["bundled", "user", "project"] as const);
const TerminalRunStatusSchema = literalEnum(["done", "failed", "aborted"] as const);
const ActiveRunStatusSchema = literalEnum(["queued", "running"] as const);
const RunStatusSchema = literalEnum(["queued", "running", "done", "failed", "aborted"] as const);
const SessionStatusSchema = literalEnum(["queued", "running", "idle"] as const);
const WaitReasonSchema = literalEnum(["any", "timeout", "interrupted"] as const, {
  description:
    'Present only when wait or stop ended before every target finished; omitted when "complete".',
});
const PeekToolStatusSchema = literalEnum(["not_started", "running", "done", "failed"] as const);

export const SubagentOutputSchema = Type.Union([
  Type.Object(
    {
      dispatchId: Type.String({
        description: "Opaque id shared by every run started in this dispatch batch.",
      }),
      sessions: Type.Array(Type.String(), {
        description: "Session ids in the same order as input runs.",
      }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      error: Type.String({ description: "Stable error code when pre-flight validation fails." }),
      message: Type.String(),
      session: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      cwd: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
]);

const ItemErrorSchema = Type.Object(
  {
    session: Type.String(),
    error: literalEnum(["UNKNOWN_SESSION", "NO_RUN"] as const),
    message: Type.String(),
  },
  { title: "SubagentItemError", additionalProperties: false },
);

const WaitRunItemSchema = Type.Union([
  Type.Object(
    {
      dispatchId: Type.Optional(Type.String()),
      session: Type.String(),
      name: Type.String(),
      status: Type.Literal("done"),
      output: Type.String({
        description: "Final reply text, capped at 50 KiB UTF-8 on whole code points.",
      }),
      truncated: Type.Optional(Type.Boolean()),
      fullOutputPath: Type.Optional(
        Type.String({
          description: "Temporary file holding the untruncated text, when it was saved.",
        }),
      ),
    },
    { title: "SubagentDoneRun", additionalProperties: false },
  ),
  Type.Object(
    {
      dispatchId: Type.Optional(Type.String()),
      session: Type.String(),
      name: Type.String(),
      status: Type.Literal("failed"),
      error: Type.String({ description: "Stable run failure code." }),
      message: Type.String(),
      partialOutput: Type.Optional(
        Type.String({
          description: "Intermediate text before the run failed, not a final result.",
        }),
      ),
      truncated: Type.Optional(Type.Boolean()),
      fullOutputPath: Type.Optional(
        Type.String({
          description: "Temporary file holding the untruncated text, when it was saved.",
        }),
      ),
    },
    { title: "SubagentFailedRun", additionalProperties: false },
  ),
  Type.Object(
    {
      dispatchId: Type.Optional(Type.String()),
      session: Type.String(),
      name: Type.String(),
      status: Type.Literal("aborted"),
      partialOutput: Type.Optional(
        Type.String({
          description: "Intermediate text before the run stopped, not a final result.",
        }),
      ),
      truncated: Type.Optional(Type.Boolean()),
      fullOutputPath: Type.Optional(
        Type.String({
          description: "Temporary file holding the untruncated text, when it was saved.",
        }),
      ),
    },
    { title: "SubagentAbortedRun", additionalProperties: false },
  ),
  Type.Object(
    {
      dispatchId: Type.Optional(Type.String()),
      session: Type.String(),
      name: Type.String(),
      status: ActiveRunStatusSchema,
    },
    { title: "SubagentPendingRun", additionalProperties: false },
  ),
  ItemErrorSchema,
]);

const SessionLastRunSchema = Type.Object(
  {
    dispatchId: Type.Optional(Type.String()),
    status: TerminalRunStatusSchema,
    durationMs: Type.Optional(Type.Number()),
    cost: Type.Optional(Type.Number()),
  },
  { title: "SubagentLastRun", additionalProperties: false },
);

const SessionListItemSchema = Type.Union([
  Type.Object(
    {
      session: Type.String(),
      name: Type.String(),
      status: SessionStatusSchema,
      dispatchId: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinking: Type.Optional(ThinkingLevelSchema),
      toolCount: Type.Integer({ minimum: 0 }),
      task: Type.Optional(
        Type.String({ description: "Latest task preview (up to 80 characters)." }),
      ),
      last: Type.Optional(SessionLastRunSchema),
    },
    { title: "SubagentSessionInfo", additionalProperties: false },
  ),
  ItemErrorSchema,
]);

const AgentInfoSchema = Type.Object(
  {
    name: Type.String(),
    description: Type.String(),
    scope: AgentScopeSchema,
    model: Type.Optional(Type.String()),
    thinking: Type.Optional(ThinkingLevelSchema),
    tools: Type.Optional(
      Type.Array(Type.String(), {
        description: "Explicit tool allowlist; omitted when the agent inherits default tools.",
      }),
    ),
  },
  { title: "SubagentAgentInfo", additionalProperties: false },
);

const PeekActivitySchema = Type.Union([
  Type.Object(
    {
      type: Type.Literal("text"),
      text: Type.String({ description: "Assistant speech preview (up to 300 characters)." }),
    },
    { title: "SubagentTextActivity", additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("tool"),
      name: Type.String(),
      status: PeekToolStatusSchema,
      durationMs: Type.Optional(Type.Number()),
      argsPreview: Type.Optional(
        Type.String({ description: "Possibly truncated JSON preview of arguments." }),
      ),
      output: Type.Optional(Type.String({ description: "Observed tool output tail preview." })),
    },
    { title: "SubagentToolActivity", additionalProperties: false },
  ),
]);

const PeekRunItemSchema = Type.Union([
  Type.Object(
    {
      dispatchId: Type.Optional(Type.String()),
      session: Type.String(),
      name: Type.String(),
      status: RunStatusSchema,
      task: Type.String({ description: "Task preview (up to 300 characters)." }),
      activity: Type.Array(PeekActivitySchema, {
        description: "Recent activity items ordered oldest to newest.",
      }),
      durationMs: Type.Optional(Type.Number()),
      quietMs: Type.Optional(Type.Number()),
      turns: Type.Optional(Type.Integer({ minimum: 1 })),
      contextTokens: Type.Optional(Type.Integer({ minimum: 1 })),
      omittedActivity: Type.Optional(Type.Integer({ minimum: 1 })),
    },
    { title: "SubagentLivePeek", additionalProperties: false },
  ),
  Type.Object(
    {
      dispatchId: Type.Optional(Type.String()),
      session: Type.String(),
      name: Type.String(),
      status: TerminalRunStatusSchema,
    },
    { title: "SubagentFinishedPeek", additionalProperties: false },
  ),
  Type.Object(
    {
      session: Type.String(),
      name: Type.String(),
      status: Type.Literal("idle"),
      diagnostic: Type.Optional(Type.String()),
    },
    { title: "SubagentIdlePeek", additionalProperties: false },
  ),
  ItemErrorSchema,
]);

const SteerFailureSchema = Type.Object(
  {
    session: Type.String(),
    error: Type.String(),
    message: Type.String(),
  },
  { title: "SubagentSteerFailure", additionalProperties: false },
);

export const ControlOutputSchema = Type.Union([
  Type.Object(
    {
      reason: Type.Optional(WaitReasonSchema),
      runs: Type.Array(WaitRunItemSchema),
      error: Type.Optional(Type.String()),
      message: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sessions: Type.Array(SessionListItemSchema),
      error: Type.Optional(Type.String()),
      message: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      agents: Type.Array(AgentInfoSchema),
      diagnostics: Type.Optional(Type.Array(Type.String())),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runs: Type.Array(PeekRunItemSchema),
      error: Type.Optional(Type.String()),
      message: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      steered: Type.Array(Type.String()),
      skipped: Type.Optional(Type.Array(Type.String())),
      failures: Type.Optional(Type.Array(SteerFailureSchema)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      error: Type.String(),
      message: Type.String(),
      session: Type.Optional(Type.String()),
      skipped: Type.Optional(Type.Array(Type.String())),
      failures: Type.Optional(Type.Array(SteerFailureSchema)),
    },
    { additionalProperties: false },
  ),
]);
