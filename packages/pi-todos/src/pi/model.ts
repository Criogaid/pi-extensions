/** Pure task transitions and selectors. Only final candidate states can be committed. */
import { isDeepStrictEqual } from "node:util";
import type { Static } from "typebox";
import { utf8Bytes } from "../generated/budgets.ts";
import { TASK_READ } from "./names.ts";
import {
  DEFAULT_TASK_STATUS,
  type DetailPageSchema,
  LIMITS,
  type ReadInput,
  type SummaryPageSchema,
  type SummarySchema,
  type Task,
  TaskError,
  type TaskOperation,
  type TaskPatch,
  type WriteResultSchema,
} from "./schema.ts";

export interface TaskState {
  readonly tasks: readonly Task[];
  readonly highWaterMark: number;
}
export const EMPTY_STATE: TaskState = { tasks: [], highWaterMark: 0 };
function findTask(state: TaskState, id: string): Task | undefined {
  return state.tasks.find((task) => task.id === id);
}
/** Completed and skipped tasks are settled: they leave active views and block nothing. */
export function isUnfinished(task: Task): boolean {
  return task.status === "pending" || task.status === "in_progress";
}
export function activeTasks(state: TaskState): Task[] {
  return state.tasks.filter(isUnfinished);
}
/** Tasks that are skipped in `after` but were not in `before`. */
export function newlySkippedTasks(before: TaskState, after: TaskState): Task[] {
  return after.tasks.filter(
    (task) => task.status === "skipped" && findTask(before, task.id)?.status !== "skipped",
  );
}
export function panelTasks(state: TaskState): readonly Task[] {
  return activeTasks(state).length ? state.tasks : [];
}
export function openBlockers(state: TaskState, task: Task): string[] {
  return task.dependsOn.filter((id) => {
    const prerequisite = findTask(state, id);
    return prerequisite === undefined || isUnfinished(prerequisite);
  });
}
export type TaskSummary = Readonly<Static<typeof SummarySchema>>;
function summarizeTask(state: TaskState, task: Task): TaskSummary {
  return {
    id: task.id,
    subject: task.subject,
    status: task.status,
    ...(task.owner !== undefined && { owner: task.owner }),
    blockedBy: openBlockers(state, task),
  };
}
export type SummaryPage = Readonly<Static<typeof SummaryPageSchema>>;
export type DetailPage = Readonly<Static<typeof DetailPageSchema>>;
export type ReadResult = SummaryPage | DetailPage;
export function readTasks(state: TaskState, input: ReadInput): ReadResult {
  if (input.view === "details" && input.ids) {
    const selected = input.ids.map((id) => {
      const task = findTask(state, id);
      if (!task)
        throw new TaskError("NOT_FOUND", "ids", `task does not exist; use ${TASK_READ} summary`, {
          id,
        });
      return { ...structuredClone(task), blockedBy: openBlockers(state, task) };
    });
    const tasks: DetailPage["tasks"][number][] = [];
    for (const task of selected) {
      const candidate = {
        view: "details",
        tasks: [...tasks, task],
        nextIds: input.ids.slice(tasks.length + 1),
      };
      // The first task always ships so `nextIds` advances: a task within the input limits can
      // exceed the byte budget on its own when its text is multi-byte.
      if (tasks.length > 0 && utf8Bytes(JSON.stringify(candidate)) > LIMITS.outputBytes) break;
      tasks.push(task);
    }
    return { view: "details", tasks, nextIds: input.ids.slice(tasks.length) };
  }
  return summarizeTasks(state, input);
}
export function summarizeTasks(
  state: TaskState,
  input: Pick<ReadInput, "scope" | "afterId"> = {},
): SummaryPage {
  const scope = input.scope ?? "active";
  const selected = scope === "all" ? state.tasks : activeTasks(state);
  const remaining = selected.filter(
    (task) => input.afterId === undefined || Number(task.id) > Number(input.afterId),
  );
  const tasks: TaskSummary[] = [];
  const page = (): SummaryPage => ({
    view: "summary",
    scope,
    tasks,
    total: selected.length,
    omitted: remaining.length - tasks.length,
    ...(tasks.length < remaining.length &&
      tasks.length > 0 && { nextAfterId: tasks[tasks.length - 1].id }),
  });
  for (const task of remaining.slice(0, LIMITS.summaryItems)) {
    tasks.push(summarizeTask(state, task));
    if (utf8Bytes(JSON.stringify(page())) > LIMITS.summaryBytes) {
      tasks.pop();
      break;
    }
  }
  return page();
}

export type WriteResult = Readonly<Static<typeof WriteResultSchema>>;
type OperationOutcome = WriteResult["outcomes"][number];
function patchTask(task: Task, patch: TaskPatch): Task {
  const result = { ...task, ...structuredClone(patch) };
  // Leaving `skipped` drops the stored reason; one supplied for another status is kept for validateSkipReason to reject.
  const skipReason = result.status === "skipped" ? result.skipReason : patch.skipReason;
  return {
    id: result.id,
    subject: result.subject,
    description: result.description,
    status: result.status,
    dependsOn: result.dependsOn,
    ...(result.progress != null && { progress: result.progress }),
    ...(skipReason != null && { skipReason }),
    ...(result.activeForm != null && { activeForm: result.activeForm }),
    ...(result.owner != null && { owner: result.owner }),
    ...(result.metadata != null && { metadata: result.metadata }),
  };
}
export function validateTaskSize(task: Task, operationIndex?: number): void {
  if (JSON.stringify(task).length > LIMITS.taskJsonChars)
    throw new TaskError(
      "INVALID_ARGUMENTS",
      "task",
      `serialized task must fit ${LIMITS.taskJsonChars} characters`,
      { index: operationIndex, id: task.id },
    );
}

/** A task has a skip reason exactly while it is skipped. */
export function validateSkipReason(task: Task, operationIndex?: number): void {
  if ((task.status === "skipped") === (task.skipReason !== undefined)) return;
  throw new TaskError(
    "INVALID_ARGUMENTS",
    "skipReason",
    task.status === "skipped"
      ? "is required while status is skipped; state why the task will not be done"
      : "is only allowed with status skipped",
    { index: operationIndex, id: task.id },
  );
}

const LIST_CAP = 10;

/** Check graph invariants once on the final graph, including after snapshot decoding. */
export function validateGraph(state: TaskState): void {
  const byId = new Map(state.tasks.map((task) => [task.id, task]));
  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of state.tasks) {
    pending.set(task.id, task.dependsOn.length);
    for (const id of task.dependsOn) {
      if (!byId.has(id) || id === task.id)
        throw new TaskError(
          "INVALID_GRAPH",
          "dependsOn",
          "prerequisites must exist and differ from the task",
          { id: task.id },
        );
      const rows = dependents.get(id) ?? [];
      rows.push(task.id);
      dependents.set(id, rows);
    }
  }
  const ready = state.tasks.filter((task) => task.dependsOn.length === 0).map((task) => task.id);
  for (let index = 0; index < ready.length; index++) {
    for (const id of dependents.get(ready[index]) ?? []) {
      // Every dependent was inserted into pending while validating the graph.
      // biome-ignore lint/style/noNonNullAssertion: every dependent was inserted into pending while validating the graph.
      const count = pending.get(id)!;
      pending.set(id, count - 1);
      if (count === 1) ready.push(id);
    }
  }
  if (ready.length !== state.tasks.length) {
    // Tasks that never became ready are in a cycle or wait on one; naming them tells the caller what to change.
    const orderable = new Set(ready);
    const stuck = state.tasks.filter((task) => !orderable.has(task.id)).map((task) => task.id);
    const shown = stuck.slice(0, LIST_CAP).join(", ");
    throw new TaskError(
      "INVALID_GRAPH",
      "dependsOn",
      `dependencies must not contain a cycle; tasks that cannot be ordered: ${shown}${stuck.length > LIST_CAP ? `, and ${stuck.length - LIST_CAP} more` : ""}`,
    );
  }
}

/** Refs start with a letter, IDs with a nonzero digit; the schemas keep the two disjoint. */
const isRef = (value: string): boolean => !/^[1-9]/.test(value);

const REF_HINT = "; to target a task created in this request, give its create a ref and use that";

/** Resolve an operation target or dependency entry: existing IDs as given, refs to tasks created earlier in this request. */
function resolveTask(
  entry: string,
  field: "id" | "dependsOn",
  tasks: readonly Task[],
  originalIds: ReadonlySet<string>,
  refs: ReadonlyMap<string, string>,
  operationIndex: number,
): Task {
  const byRef = isRef(entry);
  const targetId = byRef ? refs.get(entry) : entry;
  if (targetId === undefined)
    throw new TaskError(
      "NOT_FOUND",
      field,
      `ref "${entry}" must be created earlier in this request`,
      { index: operationIndex },
    );
  const current = tasks.find((task) => task.id === targetId);
  // A ref names a task created in this request; a numeric ID must predate it.
  if (!current || (!byRef && !originalIds.has(targetId)))
    throw new TaskError(
      "NOT_FOUND",
      field,
      byRef
        ? `ref "${entry}" names a task already deleted in this request`
        : `ID must exist before this request and not have been deleted${REF_HINT}`,
      { index: operationIndex, ...(!byRef && { id: entry }) },
    );
  return current;
}

export function applyOperations(
  state: TaskState,
  operations: readonly TaskOperation[],
): { state: TaskState; result: WriteResult } {
  const originalIds = new Set(state.tasks.map((task) => task.id));
  let tasks = [...state.tasks];
  let highWaterMark = state.highWaterMark;
  const outcomes: OperationOutcome[] = [];
  const refs = new Map<string, string>();
  // A dependent is reported once per batch, by the first delete that releases it, so the result grows with the
  // tasks affected rather than with deletes times dependents.
  const released = new Set<string>();
  for (const [operationIndex, operation] of operations.entries()) {
    const requested =
      operation.action === "create"
        ? operation.task
        : operation.action === "update"
          ? operation.set
          : undefined;
    const patch = requested?.dependsOn
      ? {
          ...requested,
          dependsOn: requested.dependsOn.map(
            (entry) => resolveTask(entry, "dependsOn", tasks, originalIds, refs, operationIndex).id,
          ),
        }
      : requested;
    if (operation.action === "create") {
      if (operation.ref !== undefined && refs.has(operation.ref))
        throw new TaskError("INVALID_ARGUMENTS", "ref", "must be unique within the request", {
          index: operationIndex,
        });
      if (!Number.isSafeInteger(++highWaterMark))
        throw new TaskError("INVALID_ARGUMENTS", "id", "task ID space exhausted", {
          index: operationIndex,
        });
      const task = patchTask(
        {
          id: String(highWaterMark),
          subject: operation.task.subject,
          description: operation.task.description,
          status: DEFAULT_TASK_STATUS,
          dependsOn: [],
        },
        patch ?? operation.task,
      );
      validateTaskSize(task, operationIndex);
      validateSkipReason(task, operationIndex);
      tasks.push(task);
      if (operation.ref !== undefined) refs.set(operation.ref, task.id);
      outcomes.push({
        action: operation.action,
        id: task.id,
        changed: true,
        ...(operation.ref !== undefined && { ref: operation.ref }),
      });
      continue;
    }
    const current = resolveTask(operation.id, "id", tasks, originalIds, refs, operationIndex);
    if (operation.action === "delete") {
      const newlyReleased = tasks
        .filter((task) => task.dependsOn.includes(current.id) && !released.has(task.id))
        .map((task) => task.id);
      for (const id of newlyReleased) released.add(id);
      tasks = tasks
        .filter((task) => task.id !== current.id)
        .map((task) => ({ ...task, dependsOn: task.dependsOn.filter((id) => id !== current.id) }));
      outcomes.push({
        action: operation.action,
        id: current.id,
        changed: true,
        ...(newlyReleased.length > 0 && { released: newlyReleased }),
      });
    } else {
      const task = patchTask(current, patch ?? operation.set);
      validateTaskSize(task, operationIndex);
      validateSkipReason(task, operationIndex);
      tasks = tasks.map((other) => (other.id === task.id ? task : other));
      outcomes.push({
        action: operation.action,
        id: task.id,
        changed: !isDeepStrictEqual(task, current),
      });
    }
  }
  const candidate = { tasks, highWaterMark };
  validateGraph(candidate);
  const changed = !isDeepStrictEqual(state, candidate);
  const final = changed ? candidate : state;
  const active = summarizeTasks(final);
  const next = activeTasks(final).find(
    (task) =>
      task.status === "pending" &&
      task.owner === undefined &&
      openBlockers(final, task).length === 0,
  );
  return {
    state: final,
    result: { changed, outcomes, active, ...(next && { nextReady: summarizeTask(final, next) }) },
  };
}

export interface TaskCounts {
  total: number;
  pending: number;
  inProgress: number;
  completed: number;
  skipped: number;
}
export function countTasks(tasks: readonly Task[]): TaskCounts {
  const counts = { total: tasks.length, pending: 0, inProgress: 0, completed: 0, skipped: 0 };
  for (const task of tasks) {
    if (task.status === "pending") counts.pending++;
    else if (task.status === "in_progress") counts.inProgress++;
    else if (task.status === "completed") counts.completed++;
    else counts.skipped++;
  }
  return counts;
}
