import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeInline } from "../../generated/terminal-text.ts";
import { sessionIdOf } from "../host.ts";
import { openBlockers, type TaskState } from "../model.ts";
import { formatCommandLine, formatCountsHeader, formatTaskDetails } from "../render/format.ts";
import { LIMITS, TaskError } from "../schema.ts";
import { getForegroundState, getTaskState } from "../store.ts";

export const COMMAND_NAME = "tasks";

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
