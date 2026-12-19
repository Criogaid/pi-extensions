import { type SessionCtx, sessionIdOf } from "./host.ts";
import { replayFromBranch } from "./persistence.ts";
import { EMPTY_STATE, type TaskState } from "./model.ts";
import { TaskError } from "./schema.ts";

/**
 * Live task lists keyed by session id, so a detached or child session in the
 * same process can never read or overwrite another session's list.
 */
const sessions = new Map<string, TaskState | Error>();

/**
 * The session whose list the UI shows. Renderers have no session context, so
 * the first UI-bearing session claims the foreground and later ones render
 * nothing of their own.
 */
let foreground: string | undefined;

export function restoreTaskState(
  sessionId: string,
  manager: SessionCtx["sessionManager"],
): Error | undefined {
  try {
    setTaskState(sessionId, replayFromBranch(manager.getBranch()));
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    failSession(sessionId, error);
    return error;
  }
}

// SDK sessions can execute tools before bindExtensions emits session_start.
export function openTaskSession(ctx: SessionCtx): { id: string; state: TaskState } {
  const id = sessionIdOf(ctx);
  if (!sessions.has(id)) restoreTaskState(id, ctx.sessionManager);
  return { id, state: getTaskState(id) };
}

/** Read the live cache only. Context projection reads its own historical snapshot. */
export function getTaskState(sessionId: string): TaskState {
  const state = sessions.get(sessionId);
  if (state instanceof Error)
    throw new TaskError(
      "ABORTED",
      "session",
      "task restoration failed; start a new session or select a valid branch",
      { cause: state },
    );
  return state ?? EMPTY_STATE;
}

export function setTaskState(sessionId: string, state: TaskState): void {
  sessions.set(sessionId, state);
}

export function failSession(sessionId: string, error: Error): void {
  sessions.set(sessionId, error);
}

export function evictSession(sessionId: string): void {
  sessions.delete(sessionId);
}

export function getForeground(): string | undefined {
  return foreground;
}

export function setForeground(sessionId: string): void {
  foreground = sessionId;
}

export function clearForeground(): void {
  foreground = undefined;
}

export function getForegroundState(): TaskState {
  const state = foreground === undefined ? undefined : sessions.get(foreground);
  return state === undefined || state instanceof Error ? EMPTY_STATE : state;
}

/** Drop all module state. The store is process-global, so test isolation needs this. */
export function __resetState(): void {
  sessions.clear();
  foreground = undefined;
}
