/** Two tool boundaries over one session state and one synchronous commit path. */
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Guidance, GuidanceFields } from "./config.ts";
import { formatCommandLine, formatCountsHeader, formatTaskDetails } from "./format.ts";
import { sessionIdOf } from "./host.ts";
import {
  applyOperations,
  isRecord,
  openBlockers,
  type ReadResult,
  readTasks,
  summarizeTasks,
  type TaskState,
  type WriteResult,
} from "./model.ts";
import { TASK_READ, TASK_WRITE, type TaskToolName } from "./names.ts";
import { snapshotOf, TASKS_SNAPSHOT_TYPE } from "./persistence.ts";
import { errorPayload } from "./generated/errors.ts";
import { sanitizeInline } from "./generated/terminal-text.ts";
import {
  DetailPageSchema,
  type Failure,
  FailureSchema,
  LIMITS,
  parseRead,
  parseWrite,
  ReadSchema,
  SummaryPageSchema,
  TaskError,
  WriteResultSchema,
  WriteSchema,
} from "./schema.ts";
import { getForegroundState, getTaskState, setTaskState } from "./store.ts";

export const COMMAND_NAME = "tasks";
export const DEFAULT_GUIDANCE: Record<TaskToolName, Required<GuidanceFields>> = {
  [TASK_READ]: {
    description:
      "Read session tasks. Summary defaults to unfinished work; details requires ids and forbids scope/afterId. Follow returned continuation fields for omitted tasks.",
    promptSnippet: "Read current task summaries or selected task details",
    promptGuidelines: [
      "Use task reads when required facts are missing; write results already include the current active summary.",
    ],
  },
  [TASK_WRITE]: {
    description:
      "Apply an ordered batch of task creates, updates, and deletions atomically. Any invalid operation or final dependency graph rejects the entire batch. Referenced IDs must predate the request, or be a ref from an earlier create.",
    promptSnippet: "Create or revise the session plan in one atomic batch",
    promptGuidelines: [
      "Track commitments when their requirements or progress would otherwise be lost; skip bookkeeping for trivial work.",
      "Submit ready plan changes together in one TaskWrite operations array, including completing work and starting the next task.",
      "Keep requirements in description and replace progress with the latest useful checkpoint. Complete only verified work; delete work that is no longer required.",
      "Give a create a ref to depend on it from later operations in the same batch (dependsOn, update, delete) instead of waiting for its ID.",
      "Supplied fields replace their values; null clears optional fields. Use dependsOn: [] to remove dependencies. Status changes do not enforce scheduling.",
    ],
  },
};
function guidanceFor(name: TaskToolName, guidance: Guidance): Required<GuidanceFields> {
  return { ...DEFAULT_GUIDANCE[name], ...guidance[name] };
}
type ToolResult = ReadResult | WriteResult | Failure;
function resultOf(output: ToolResult) {
  // Task metadata is validated as JSON at input; the remaining fields are schema-derived JSON values.
  return {
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
    details: output,
    structuredContent: output as JsonValue,
    isError: "error" in output,
  };
}
function failure(error: unknown, state?: TaskState): ReturnType<typeof resultOf> {
  if (!(error instanceof TaskError)) throw error;
  // FailureSchema describes this payload; errorPayload only guarantees that facts never replace the code.
  return resultOf(
    errorPayload(error.code, error.message, {
      field: error.field,
      ...(error.index !== undefined && { index: error.index }),
      ...(error.id !== undefined && { id: error.id }),
      ...(state && { active: summarizeTasks(state) }),
    }) as Failure,
  );
}

export function registerTaskTools(pi: ExtensionAPI, guidance: Guidance = {}): void {
  pi.registerTool<typeof WriteSchema, ToolResult>({
    name: TASK_WRITE,
    label: TASK_WRITE,
    ...guidanceFor(TASK_WRITE, guidance),
    parameters: WriteSchema,
    // Changes only this session's task list: nothing outside Pi, and no prompt in permission extensions.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    outputSchema: Type.Union([WriteResultSchema, FailureSchema]),
    executionMode: "sequential",
    // Validate raw input before the host's coercion; never repair or change it.
    prepareArguments: parseWrite,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      let state: TaskState | undefined;
      try {
        const sessionId = sessionIdOf(ctx);
        state = getTaskState(sessionId);
        if (signal?.aborted)
          throw new TaskError("ABORTED", "request", "was aborted before committing");
        // No await between evaluation, persistence, and publication: nested calls cannot interleave.
        const candidate = applyOperations(state, params.operations);
        if (candidate.result.changed) {
          try {
            pi.appendEntry(TASKS_SNAPSHOT_TYPE, snapshotOf(candidate.state, toolCallId));
          } catch (error) {
            throw new TaskError(
              "STORAGE_ERROR",
              "snapshot",
              "persistence failed",
              undefined,
              undefined,
              {
                cause: error,
              },
            );
          }
          setTaskState(sessionId, candidate.state);
        }
        return resultOf(candidate.result);
      } catch (error) {
        return failure(error, state);
      }
    },
    renderCall: (_args, theme) => new Text(theme.fg("toolTitle", theme.bold(TASK_WRITE)), 0, 0),
    renderResult: (result, options, theme, context) =>
      renderResult(result, options.expanded, context.isError, theme),
  });
  pi.registerTool<typeof ReadSchema, ToolResult>({
    name: TASK_READ,
    label: TASK_READ,
    ...guidanceFor(TASK_READ, guidance),
    parameters: ReadSchema,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    outputSchema: Type.Union([SummaryPageSchema, DetailPageSchema, FailureSchema]),
    executionMode: "sequential",
    prepareArguments: parseRead,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      let state: TaskState | undefined;
      try {
        state = getTaskState(sessionIdOf(ctx));
        return resultOf(readTasks(state, params));
      } catch (error) {
        return failure(error, state);
      }
    },
    renderCall: (_args, theme) => new Text(theme.fg("toolTitle", theme.bold(TASK_READ)), 0, 0),
    renderResult: (result, options, theme, context) =>
      renderResult(result, options.expanded, context.isError, theme),
  });
}
function renderResult(
  result: { content: readonly { type: string; text?: string }[]; details?: unknown },
  expanded: boolean,
  isError: boolean,
  theme: Theme,
): Text {
  const output = result.details;
  const text = result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
  // Replayed results may carry the previous ok flag and nested error, or lack details entirely.
  if (isError || !isRecord(output) || "error" in output || ("ok" in output && output.ok !== true))
    return new Text(theme.fg("error", sanitizeInline(text)), 0, 0);
  let heading: string;
  if (Array.isArray(output.outcomes) && typeof output.changed === "boolean")
    heading = `${output.changed ? "Saved" : "Unchanged"}: ${output.outcomes.length} operations`;
  else if (Array.isArray(output.tasks) && (output.view === "summary" || output.view === "details"))
    heading = `${output.tasks.length} tasks returned`;
  else return new Text(sanitizeInline(text), 0, 0);
  return new Text(
    theme.fg("success", heading) + (expanded ? `\n${sanitizeInline(text)}` : ""),
    0,
    0,
  );
}
export function registerTasksCommand(pi: ExtensionAPI): void {
  pi.registerCommand(COMMAND_NAME, {
    description: "Show all session tasks grouped by status, or one task's details with /tasks <id>",
    // Completion has no session context; it reads the foreground session the panel shows.
    getArgumentCompletions: (prefix) => {
      const { tasks } = getForegroundState();
      const wanted = prefix.trim().replace(/^#/, "");
      const items = tasks
        .filter((task) => task.id.startsWith(wanted))
        .slice(0, LIMITS.summaryItems)
        .map((task) => ({
          value: task.id,
          label: `#${task.id} ${sanitizeInline(task.subject)}`,
          description: task.status,
        }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/tasks requires interactive mode", "error");
        return;
      }
      let state: TaskState;
      try {
        state = getTaskState(sessionIdOf(ctx));
      } catch (error) {
        // A failed restoration blocks task access; report it as the tools do instead of throwing from the command.
        if (!(error instanceof TaskError)) throw error;
        ctx.ui.notify(sanitizeInline(error.message), "error");
        return;
      }
      const query = args.trim();
      if (query) {
        const id = /^#?([1-9][0-9]*)$/.exec(query)?.[1];
        if (id === undefined) {
          ctx.ui.notify(
            "Usage: /tasks [id] — list all tasks, or show one task's details.",
            "error",
          );
          return;
        }
        const task = state.tasks.find((candidate) => candidate.id === id);
        if (!task) ctx.ui.notify(`Task #${id} does not exist.`, "error");
        else ctx.ui.notify(formatTaskDetails(task, openBlockers(state, task)), "info");
        return;
      }
      if (!state.tasks.length) {
        ctx.ui.notify("No tasks yet.", "info");
        return;
      }
      const lines = [formatCountsHeader(state.tasks)];
      for (const status of ["in_progress", "pending", "completed"] as const) {
        const group = state.tasks.filter((task) => task.status === status);
        if (group.length)
          lines.push(
            `── ${status} ──`,
            ...group.map((task) => formatCommandLine(task, openBlockers(state, task))),
          );
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
