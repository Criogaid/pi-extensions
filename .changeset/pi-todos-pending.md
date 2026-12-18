---
"@criogaid/pi-todos": minor
---

Replace the `todo` tool with session-based TaskRead and TaskWrite.

**Changed**

- **Breaking:** TaskRead and atomic batched TaskWrite replace the `todo` tool. Tasks have IDs, requirements, latest progress and `dependsOn`.
- **Breaking:** `/tasks` replaces `/todos`.
- **Breaking:** `taskContext` replaces `resumeContext`. Unknown, removed or malformed configuration fields are rejected.
- **Breaking:** Lists saved by the `todo` tool are not restored. Only snapshot format 2 is read.
- Blockers derive from `dependsOn`. Missing references, self-dependencies and cycles in the final state are rejected. Arrays and metadata are replaced whole, and `null` clears optional fields.
- Writes return the final state and the next ready task. Reads page summaries or return full details. Duplicate IDs are rejected at runtime, and the schemas omit `uniqueItems` for OpenAI Codex strict mode.
- Failures return `error` with the code, field and message, and the operation index and task ID when known. Results have no `ok` field. After `storage_error`, reads show the unchanged in-memory state.
- Completed tasks stay readable and can be reopened. The panel hides when all tasks are completed.
- Unfinished tasks are added to model context while their snapshot is hidden, such as after compaction.
- No-op writes save nothing. A failed batch changes nothing.
- Pi versions without `MouseRegion` are no longer supported.
- Require Node.js 22.19 or newer.

**Added**

- Optional batch-local `ref` on `create`, usable by later `dependsOn`, `update` and `delete` in the same batch.
- `/tasks <id>` shows one task's stored fields, with ID completion.
- `delete` outcomes list `released` task IDs.
