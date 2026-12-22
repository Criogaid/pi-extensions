# Task tools

English · [简体中文](tool-schema.zh-CN.md)

`TaskRead` and `TaskWrite` operate on one session-local state. Their schemas,
result shapes, and limits live in [`schema.ts`](../src/pi/schema.ts); domain
transitions and shared selectors live in [`model.ts`](../src/pi/model.ts).

## Task model

| Field | Meaning |
| --- | --- |
| `id` | Assigned positive decimal string. Stable within branch history; deletion never resets allocation. |
| `subject` | Required outcome title. |
| `description` | Required requirements, constraints, and completion criteria. |
| `progress` | Optional replaceable checkpoint with findings and next action. |
| `skipReason` | Why a skipped task will not be done. Present exactly while the task is skipped. |
| `status` | `pending`, `in_progress`, `completed`, or `skipped`. Creation defaults to pending. |
| `dependsOn` | Prerequisite IDs, stored only on the dependent task. Defaults to an empty array on creation. |
| `owner` | Optional assignment label, with no locking or subagent authority. |
| `activeForm` | Optional display label while in progress. |
| `metadata` | Optional JSON object. No key has visibility or scheduling semantics. |

All text fields require a non-whitespace character. Optional fields may be
cleared with `null`; omitted fields remain unchanged. Arrays and metadata are
replaced as a whole. A `null` value inside metadata is ordinary data.

All status transitions are allowed. Dependencies do not enforce starting order.
A prerequisite becoming completed or skipped stops blocking its dependents; reopening it
restores the blocker without reopening those dependents. Every view derives
`blockedBy` from unfinished prerequisites. The complete relation remains
available as `dependsOn` in task details.

`skipped` records a decision not to do a planned task. The operation that sets it
must also set `skipReason`; otherwise the batch fails with `INVALID_ARGUMENTS` on
`skipReason`. `progress` keeps its last checkpoint. The reason can be replaced
later, but not cleared while the task stays skipped, and it is rejected with any
other status. A skipped task can be reopened like a completed one, which removes
the reason. Leave a task `pending` when it is only postponed.

The default guidance asks the model to take ready tasks in ID order and to skip
explicitly instead of passing over a task. Nothing enforces this, and results
carry no reminders about it.

## TaskWrite

```ts
TaskWrite({
  operations: [
    { action: "update", id: "1", set: { status: "completed", progress: "Checks passed" } },
    { action: "update", id: "2", set: { status: "in_progress", dependsOn: ["1"] } },
    { action: "create", task: { subject: "Investigate the new issue", description: "Identify the cause" } }
  ]
})
```

A `create` operation may carry a `ref` (a letter followed by letters, digits,
`_` or `-`; at most 40 characters; unique within the request). Later `dependsOn`
entries in the same request may name that ref instead of an ID, so a dependent
plan is written in one call: `{ action: "create", ref: "a", task: {...} }` then
`{ action: "create", task: { ..., dependsOn: ["a", "3"] } }`. A ref resolves to a
task created earlier in the request; forward or unknown refs reject the batch.
Refs are never stored. `update` and `delete` may also target a task by ref
when it was created earlier in the request; numeric IDs must still predate the
request. A `create` outcome echoes its `ref` next to the assigned `id`. A `delete` outcome
lists `released` task IDs whose `dependsOn` contained the deleted task, since
deletion removes that dependency; re-add one with `update` if it still applies.

One operation uses the same array shape. `create.task` requires subject and
description and accepts the remaining editable fields. `update.set` accepts
any subset of editable fields, including an empty no-op object. `delete`
requires only `id`; it removes the task and references to it. Deletion does not
mean completion.

Operations execute in order on an unpublished candidate. Numeric IDs referenced
anywhere must already exist before the request. To link tasks created in the same
request, give the `create` a `ref` and use it in later operations. Updating a
task after deleting it fails. A final dependency
graph with missing IDs, self-dependencies, or a cycle rejects the whole batch.
Intermediate graph cycles are allowed if later operations resolve them.

Storage trade-off: each saved change appends one full task snapshot, which keeps
restoration and branch navigation a single decode with no replay. Session files
therefore grow with writes × tasks. By arithmetic on typical record sizes: 10
tasks with 300-character requirements over 50 writes is about 0.3 MB; 20 tasks
with 800 characters over 100 writes about 2 MB; 50 tasks with 2,000 characters
over 200 writes about 22 MB. Batching changes into fewer writes lowers it.
There is no cap on the number of tasks in a session. Measured on 2026-11-12 with
300-character requirements, a one-operation write took about 1 ms to apply and
serialize at 1,000 tasks (0.38 MB snapshot) and under 6 ms at 5,000 tasks
(1.9 MB snapshot), so the cost is storage, not time. Delete work that is no
longer required to keep snapshots small.

A changed candidate is saved once before publication. Rejected batches publish
nothing and allocate no IDs. A batch with no net state change saves no snapshot.
Evaluation, append, and publication run synchronously without an await between
them, including inside concurrent nested calls.

```ts
{
  changed: boolean,
  outcomes: Array<{
    action: "create" | "update" | "delete",
    id: string,
    ref?: string,        // create only: echoes the request's ref
    released?: string[], // delete only: dependents that lost the dependency; omitted when empty
    changed: boolean
  }>,
  active: SummaryPage,
  nextReady?: TaskSummary
}
```

Outcomes correspond to operations in input order. Their `changed` flags describe
each operation; the top-level flag describes the net change. Hints come only from
the final state. `nextReady` is the first pending, unowned task without current
blockers. It is a suggestion, not a reservation or scheduling constraint.

## TaskRead

```ts
TaskRead({})
TaskRead({ view: "summary", scope: "all", afterId: "20" })
TaskRead({ view: "details", ids: ["1", "2"] })
```

Summary is the default. `scope` defaults to `active` (unfinished tasks); `all`
includes completed and skipped tasks. Tasks are ordered by numeric creation ID. `afterId`
is an exclusive cursor, so a deleted task can still be used as a cursor. A page
reports total matching tasks and the number remaining after that page. Follow
`nextAfterId` with the same scope while tasks remain omitted.

Details requires `ids` and forbids `scope` and `afterId`. It returns complete
stored tasks plus current `blockedBy`, in requested order. To stay within the
output budget, it may return only a prefix of the requested tasks. Follow
`nextIds` in another details request. It never silently truncates stored fields.
Any unknown selected ID rejects the request without returning partial details.

```ts
type TaskSummary = { id: string, subject: string, status: string, owner?: string, blockedBy: string[] };
type SummaryPage = {
  view: "summary", scope: "active" | "all",
  tasks: TaskSummary[], total: number, omitted: number, nextAfterId?: string
};
type DetailPage = { view: "details", tasks: TaskDetail[], nextIds: string[] };
```

## Bounds

These are safety and attention budgets, not configuration options. Update
[`LIMITS`](../src/pi/schema.ts), this section, and the linked README together.
Output budgets count UTF-8 bytes of the serialized JSON; the stored-task bound
counts JavaScript string length (UTF-16 units); text schema bounds and context
field shortening count Unicode code points.

| Input or view | Bound |
| --- | --- |
| Operations per write | 50 |
| Prerequisites per task | 100 distinct IDs (or batch refs in a request) |
| Batch ref name | 40 characters: a letter, then letters, digits, `_` or `-` |
| Selected detail IDs per read | 5 |
| Subject | 240 code points |
| Requirements | 8,000 code points |
| Progress | 2,000 code points |
| Owner or active label | 160 code points |
| Stored task serialized as JSON | 16,000 UTF-16 units |
| JSON nesting, including the request or snapshot envelope | 32 object/array levels |
| Summary page | 20 records and 8,000 UTF-8 bytes |
| Detail result | 24,000 UTF-8 bytes, but always the first selected task |
| Current-task context | 20 records and 6,000 UTF-8 bytes |
| Requirements/progress in context | At most 800 code points per field, shortened further when needed to fit |

A detail response always includes the first selected task in full, even when
its multi-byte text alone exceeds the byte budget, so `nextIds` always advances;
later tasks are added while the response stays within the budget. Smaller summary and operation limits
also bound write feedback. IDs must be positive decimal strings without a `#`,
spaces, leading zeroes, or numeric coercion. Allocation stops at the largest
safe integer. Input with unknown fields or another argument shape is rejected
before the host can coerce it. Programmatic inputs must also be JSON values;
explicit `undefined`, non-finite numbers, negative zero (it would persist as `0`),
functions, and cycles are rejected. Accepted input is copied once into plain data
before it is read again, and values that throw when inspected are rejected as invalid input.
Array indices must all be present and enumerable, with no extra enumerable string
keys. Empty arrays and explicit `null` elements are valid. Invalid array shapes
reject the entire input before execution.

## Errors and structured output

Both tools declare an `outputSchema`. One result supplies compact JSON in a single
`content` text block, renderer `details` and the object CodeMode reads from
`structuredContent`. Newlines in a subject stay inside the JSON string. Page
budgets count the serialized result including continuation fields.

Success and nested `active` summaries omit `ok`. In scripts, replace checks of
`result.ok` with `"error" in result` to detect failure and read the code from
`result.error` instead of `result.error.code`. Domain and storage failures set
`isError: true` and resolve to this object in CodeMode.

```ts
type Failure = {
  error: "INVALID_ARGUMENTS" | "NOT_FOUND" | "INVALID_GRAPH" | "ABORTED" | "STORAGE_ERROR",
  field: string,
  message: string,
  index?: number,
  id?: string,
  active?: SummaryPage
}
```

`index` is the zero-based position of the failing operation. An available state includes an active summary
for recovery, even when empty. If state is unavailable, `active` is absent.
Host validation and permission checks can reject the promise before execution.
An invalid request rejected at that stage writes nothing.

After `STORAGE_ERROR`, only the in-memory state is known to be unchanged.
Both `active` and another `TaskRead` in the same session reflect that memory.
The snapshot may already be on disk. Reload the session and verify the tasks
before retrying creates. There is no idempotency key or automatic retry.

## Persistence and lifecycle

Snapshot type `pi-todos-tasks` uses format version 2 with tasks, highWaterMark,
and the originating toolCallId. Only this format is read or written. Every task
snapshot on the selected branch must be supported and valid; invalid data is
not skipped to recover an earlier state. A restoration failure blocks task tools
until a new session or valid branch is selected. Other extensions' entries are
not task snapshots.

The terminal can display earlier results with `ok` and nested errors. Existing
session files remain untouched. There are no legacy tools, argument repairs,
snapshot converters or downgrade handlers.
No tasks are inferred from tool-result text or nested-call diagnostics.

Completed and skipped work remains stored and reopenable. No run-start clearing, hidden-task
policy, reminder timer, or resume acknowledgement exists. The
[current context policy](configuration.md#task-context) and the panel are
projections of the same state.
