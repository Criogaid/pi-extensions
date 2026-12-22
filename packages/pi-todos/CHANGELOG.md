# Changelog

## 0.3.0

### Minor Changes

- c0182f2: Click the task panel in fullscreen mode to collapse or expand it. The collapsed hint lists the ways to expand it that work in the current mode.
- c0182f2: Add a `skipped` task status for planned work the model decides not to do. Setting it requires `skipReason`. Skipped tasks stop blocking their dependents, leave active summaries, and stay visible in the panel and `/tasks`. They can be reopened. Pi shows you a notice with the reason whenever a task is skipped. The default guidance now asks the model to take tasks in ID order and to skip explicitly instead of passing over a task. Earlier versions of the plugin cannot restore a session that contains a skipped task.

## 0.2.0

### Minor Changes

- 4859d4e: **Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.
  
  - In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
  - Migration is one-way. Old locations are no longer read after migration.
  - Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.
- 4508171: - Return UPPER_SNAKE error codes: `INVALID_ARGUMENTS`, `NOT_FOUND`, `INVALID_GRAPH`, `ABORTED` and `STORAGE_ERROR`. A failed batch item is reported as `index` instead of `operationIndex`. Hooks or scripts that parse the old values need updating.
  - Count the summary, detail and current-task context budgets in UTF-8 bytes. Non-ASCII task text fits fewer records per page.
  - Declare tool annotations: `TaskRead` is read-only; `TaskWrite` changes only the session's task list.
- 3b19a80: Replace the `todo` tool with session-based TaskRead and TaskWrite.
  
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

### Patch Changes

- 0c93a70: Treat the Arabic letter mark (U+061C) like the other bidirectional control characters in displayed text.
- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- 29cd205: Show plugin messages in English.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.
- e5f10eb: Revalidate TaskRead and TaskWrite arguments after Pi’s tool_call hooks. Invalid edits now fail before they can produce unreadable task snapshots.
- d97f19c: Restore the saved task list and ID sequence on first use in SDK sessions that have not bound extensions. An unreadable history blocks writes rather than being replaced with an empty plan.

## [0.1.0] - 2026-10-08

First release.

### Added

- `todo` tool. Each call sends the complete, ordered list as `todos: [{ content, status, activeForm? }]` and replaces the previous one. At most one item may be `in_progress`; at most 100 items. Results store `details: { todos }`.
- Lists are restored from the session branch on session start, compaction and tree navigation; corrupt or failed snapshots never override the last valid list. Historical tool calls render from their own saved list.
- Live overlay above the editor. The heading counts the whole list; a finished list is dismissed at the start of the next turn.
- Overlays that overflow `maxWidgetLines` render a window over the full list with a `↑ N above · ↓ N below` footer. A changed list opens the window at the `in_progress` item (else the first unfinished one); the mouse wheel scrolls it in Pi's fullscreen renderer on Pi 0.85 or later.
- `/todos` command printing the full list grouped by status, and a collapse shortcut (`ctrl+shift+t` by default).
- One bounded unfinished-item summary in model context after session restore, compaction or branch navigation (`resumeContext`, on by default).
- Optional `pi-todos/config.json` with `maxWidgetLines`, `collapseKey`, `resumeContext` and `guidance`; read once when the extension loads.
