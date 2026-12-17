# Changelog

## 0.2.0

### Minor Changes

- 4859d4e: 统一使用 `extensions/<插件名>/config.json`。插件首次读取时会验证新配置，随后清理旧文件或原设置中的对应字段。新旧配置冲突时，已有的有效新配置优先。Code Map 与 Hashline 共用行锚点长度。
- 3b19a80: Migrate tasks to the session-based TaskRead and TaskWrite interface.
  
  **Changed**
  
  - **Breaking:** replace TaskCreate, TaskGet, TaskList, and TaskUpdate with TaskRead and atomic batched TaskWrite. No aliases or argument repair remain.
  - **Breaking:** store only `dependsOn`; derive current blockers. Reject missing references, self-dependencies, and final cycles. Arrays and metadata use whole-field replacement; null clears optional fields.
  - **Breaking:** snapshot format 2 is the only supported format. Unsupported or malformed task snapshots block task access rather than falling back. Existing session files are not converted or rewritten.
  - **Breaking:** replace resumeContext and taskReminder with taskContext. Configuration rejects unknown fields, removed keys, and malformed values instead of applying fallback defaults.
  - Requirements and latest progress have separate fields. Every write returns final-state feedback, while reads paginate bounded summaries or complete details.
  - Completed tasks stay readable and reopenable; the panel hides completed-only plans. Remove automatic clearing and metadata-based hiding.
  - Replace one-shot resume summaries and periodic reminders with a bounded view of carried-over unfinished tasks, added only while the snapshot behind it is hidden (for example after compaction). Its content and position stay fixed while messages are appended; direct task results or wrapper output carry later updates.
  - No-op writes save nothing; a failed batch changes nothing. Nested writes use the same commit path.
  - Remove the older-host MouseRegion fallback. Prewarm UI modules only after a foreground session starts.
  - Add execution-pipeline tests that can target an installed Pi host without changing checkout dependencies.
  - Require Node.js 22.19 or newer.
  - The workspace now tests against Pi 1.10.0.
  
  **Added**
  
  - Add an optional batch-local `ref` on `create` operations; `dependsOn` in later operations of the same batch may name it, so dependent plans need one `TaskWrite` call. `update` and `delete` may target such a ref, and `create` outcomes echo it. Refs are not stored.
  - `/tasks <id>` shows one task's description, progress, dependencies, and other stored fields, with task-ID argument completion.
  - `delete` outcomes list `released` IDs of tasks that lost a dependency on the deleted task.
  - GitHub Actions workflow (`.github/workflows/ci.yml`) running check, tests, and a pack dry run on Node 22.19 and 24.
  
  **Fixed**
  
  - Invalid `update`, `delete`, or unknown-`action` operations report the failing field (for example `write/operations/0/set/status`) instead of always claiming that `task` is missing.
  - `/tasks` reports a failed session restoration as an error notice instead of throwing from the command handler.
  - Recognize nested task writes as part of their visible outer tool result, preserving request prefixes in new sessions and after compaction. This also covers wrappers that omit output, fail after writing, or have truncated nested-call diagnostics.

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
