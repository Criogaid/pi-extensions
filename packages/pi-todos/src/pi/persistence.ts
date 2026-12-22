/** Full branch snapshots are the only durable task state. Unsupported data fails closed. */
import { Type } from "typebox";
import {
  EMPTY_STATE,
  type TaskState,
  validateGraph,
  validateSkipReason,
  validateTaskSize,
} from "./model.ts";
import { isRecord, TaskError, TaskSchema, validate, validateTaskFields } from "./schema.ts";

export const TASKS_SNAPSHOT_TYPE = "pi-todos-tasks";
export const TASKS_SNAPSHOT_VERSION = 2;
const SnapshotSchema = Type.Object(
  {
    version: Type.Literal(TASKS_SNAPSHOT_VERSION),
    tasks: Type.Array(TaskSchema),
    highWaterMark: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    toolCallId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export function snapshotOf(state: TaskState, toolCallId?: string) {
  return {
    version: TASKS_SNAPSHOT_VERSION,
    tasks: structuredClone(state.tasks),
    highWaterMark: state.highWaterMark,
    ...(toolCallId !== undefined && { toolCallId }),
  };
}
export function decodeSnapshot(data: unknown): TaskState {
  const snapshot = validate(SnapshotSchema, data, "snapshot");
  let previous = 0;
  for (const task of snapshot.tasks) {
    const id = Number(task.id);
    if (!Number.isSafeInteger(id) || id <= previous || id > snapshot.highWaterMark)
      throw new TaskError(
        "INVALID_ARGUMENTS",
        "snapshot.tasks.id",
        "must be unique, ordered, and within highWaterMark",
      );
    previous = id;
    validateTaskFields(task, "snapshot.task");
    validateTaskSize(task);
    validateSkipReason(task);
  }
  validateGraph(snapshot);
  return { tasks: snapshot.tasks, highWaterMark: snapshot.highWaterMark };
}
/** The task snapshots of a branch, oldest first. */
export function* snapshotEntries(
  branch: Iterable<unknown>,
): Generator<{ readonly data: unknown; readonly timestamp: unknown }> {
  for (const entry of branch) {
    if (isRecord(entry) && entry.type === "custom" && entry.customType === TASKS_SNAPSHOT_TYPE)
      yield { data: entry.data, timestamp: entry.timestamp };
  }
}
export function replayFromBranch(branch: Iterable<unknown>): TaskState {
  let result = EMPTY_STATE;
  for (const { data } of snapshotEntries(branch)) result = decodeSnapshot(data);
  return result;
}
