---
"@criogaid/pi-todos": minor
---

Migrate tasks to the session-based TaskRead and TaskWrite interface.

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

- TaskRead and TaskWrite schemas no longer use `uniqueItems`, which OpenAI Codex strict tool schemas reject. Duplicate dependency and detail IDs are still rejected at runtime, including in saved snapshots.
- Invalid `update`, `delete`, or unknown-`action` operations report the failing field (for example `write/operations/0/set/status`) instead of always claiming that `task` is missing.
- `/tasks` reports a failed session restoration as an error notice instead of throwing from the command handler.
- Recognize nested task writes as part of their visible outer tool result, preserving request prefixes in new sessions and after compaction. This also covers wrappers that omit output, fail after writing, or have truncated nested-call diagnostics.
