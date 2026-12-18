import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskSettings } from "../config.ts";
import {
  buildTaskContext,
  carriedOverTasks,
  TASK_CONTEXT_TYPE,
  taskContextIndex,
} from "../context.ts";
import { sessionIdOf, unlessStale } from "../host.ts";
import { getTaskState } from "../store.ts";

/** Carries the task list into context when the tool results that showed it are gone. */
export function registerTaskContext(pi: ExtensionAPI, settings: TaskSettings): void {
  pi.on("context", (event, ctx) => {
    if (!settings.taskContext) return;
    const branch = unlessStale(() => {
      // A failed restoration keeps blocking task access here as it does in the tools.
      getTaskState(sessionIdOf(ctx));
      return ctx.sessionManager.getBranch();
    });
    if (branch === undefined) return;
    // Drop this extension's transient view if another hook passes it back.
    const messages = event.messages.filter(
      (message) => message.role !== "custom" || message.customType !== TASK_CONTEXT_TYPE,
    );
    const visible = new Set(
      messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])),
    );
    const carried = carriedOverTasks(branch, visible);
    const content = carried && buildTaskContext(carried.state);
    if (!content) return messages.length === event.messages.length ? undefined : { messages };
    const index = taskContextIndex(messages);
    return {
      messages: [
        ...messages.slice(0, index),
        {
          role: "custom" as const,
          customType: TASK_CONTEXT_TYPE,
          content,
          display: false,
          timestamp: carried.timestamp,
        },
        ...messages.slice(index),
      ],
    };
  });
}
