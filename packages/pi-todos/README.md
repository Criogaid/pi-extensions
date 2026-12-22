<div align="center">
  <h1>pi-todos</h1>
  <p>
    <strong>Keep track of unfinished work across turns in <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    See the same tasks, dependencies and progress that the model uses to pick up where it left off.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Live plan** — Follow progress above the editor and inspect individual tasks with `/tasks`.
- **Batch updates** — Create dependent tasks together or finish one task and start the next in a single write. If any operation fails, the plan stays intact.
- **Branch history** — Recover the plan for the selected branch after a reload, compaction or branch switch, including changes made inside codemode.
- **Focused context** — Give the model a short summary of unfinished work and let it request full records as needed.

## Installation

This package is not yet on npm. It requires Pi 1.5.1+ and Node.js 22.19+; an older Pi stops at load with an error stating this. To install from source, use Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-todos
```

Start a new Pi session. Pi supplies the host packages. Use npm 11 or later and avoid loading another extension that registers `TaskWrite` or `TaskRead`.

## Quick start

In a fresh session, ask Pi to plan a fix.

> Use TaskWrite to track two steps for a CSV bug. Start reproducing the lost final row, then fix the parser once you have a failing test. Show me the plan before editing.

The panel above the editor shows the first task in progress and the second blocked by it. Run `/tasks 2` to see the requirements and the ID of the unfinished prerequisite.

## Usage

### Check what is left

Run `/tasks` to see every task grouped by status. Use `/tasks 2` or `/tasks #2` to inspect a single record. The panel hides when everything is complete or skipped. You can still read the plan or ask Pi to reopen a task. Starting another turn keeps the plan.

Press `ctrl+shift+t` to collapse or expand the panel, or click it in fullscreen mode. Long lists scroll in a window that follows the current work. In fullscreen mode you can scroll with the mouse wheel. Expand Pi's tool output to inspect the full list with the keyboard. See [Panel and /tasks](docs/overlay.md).

### Hand off the next step

> The test now reproduces the missing row. Record the failing case on the first task, mark it complete and start the parser fix. Keep the requirement to handle files without a trailing newline.

Keep the acceptance criteria in `description` and replace `progress` with the latest checkpoint. Completing a prerequisite clears its blocker. Reopening it restores the blocker without changing the dependent task's status. Multiple tasks can run at once. Dependencies guide the work without enforcing a schedule.

When Pi decides not to do a planned step, it marks the task `skipped` and records the reason in `skipReason`. Pi shows you a notice with the reason, and tasks that depend on the skipped one are no longer blocked. You can ask Pi to reopen it. A postponed task stays `pending`.

### Resume after compaction

> Read the unfinished tasks. For the parser fix, check the last checkpoint and tell me which test still needs to pass.

Pi can recover earlier work even if the original tool calls have left the conversation. Direct writes already return a summary. Inside codemode or another wrapper, return or print the `TaskWrite` result to keep it visible to the model. If the wrapper omitted it, use `TaskRead`.

## Tool reference

Both tools return compact JSON directly and the same object in CodeMode. In scripts, check `"error" in result` and read `result.error` for the code. Success and `active` summaries omit `ok`. After `STORAGE_ERROR`, the summary and further reads show only memory. Reload the session and verify the saved tasks before retrying creates.

### `TaskWrite`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `operations` | object[] | Yes | 1–50 operations applied in order as one transaction. |
| `operations[].action` | string | Yes | `create`, `update` or `delete`. |
| `ref` | string | No | On `create`, give the new task a unique name for later operations in this batch. |
| `task` | object | On create | Supply `subject` and `description`. Defaults to `status: "pending"` and no dependencies. |
| `id` | string | On update or delete | A pre-existing decimal ID such as `"1"` or an earlier `ref` in this batch. |
| `set` | object | On update | Replace only the supplied task fields. |

The last four parameters belong to individual operations. A task can also have `progress`, `owner`, `activeForm` and `metadata`. Use `null` to clear one of these optional fields. Arrays and metadata are replaced in full. Use `dependsOn: []` to clear prerequisites. Metadata cannot hide tasks. Setting `status` to `skipped` requires `skipReason` in the same operation.

Create two tasks together.

```json
{
  "operations": [
    { "action": "create", "task": { "subject": "Reproduce the failure", "description": "Find a failing input and retain it as a regression check", "status": "in_progress" } },
    { "action": "create", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior and pass the regression check" } }
  ]
}
```

If the returned IDs are `"1"` and `"2"`, finish the first and start the second in one call.

```json
{
  "operations": [
    { "action": "update", "id": "1", "set": { "status": "completed", "progress": "Regression reproduced" } },
    { "action": "update", "id": "2", "set": { "status": "in_progress", "dependsOn": ["1"] } }
  ]
}
```

To link tasks before you know their IDs, give the first one a `ref`. Later `dependsOn`, `update` and `delete` operations can use that name within the same call.

```json
{
  "operations": [
    { "action": "create", "ref": "fix", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior" } },
    { "action": "create", "task": { "subject": "Release", "description": "Tag after the fix lands", "dependsOn": ["fix"] } }
  ]
}
```

Each outcome reports its ID and echoes any `ref`. A `delete` removes the task and references to it. Its `released` list names former dependents. If several deletions affect the same dependent, only the first lists it. A missing ID or an invalid final dependency graph rejects the entire batch. Both task tools reject invalid arguments even if another extension introduced them in a `tool_call` hook.

A successful write reports the net `changed` flag, ordered `outcomes` and a bounded `active` summary. When available, `nextReady` suggests the first unowned pending task with no open blockers.

### `TaskRead`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `view` | string | No | `summary` (default) or `details`. |
| `scope` | string | No | Summary only. `active` (default) shows unfinished tasks. `all` includes completed and skipped tasks. |
| `afterId` | string | No | Summary only. Continue after this ID using the same scope. |
| `ids` | string[] | For details | 1–5 distinct IDs in the order to return. Omit `scope` and `afterId`. |

`TaskRead({})` returns up to 20 unfinished tasks in numeric ID order. Use `{"scope":"all"}` for the whole plan and pass `nextAfterId` as `afterId` to continue. A summary reports `total` and `omitted` counts.

`{"view":"details","ids":["1","2"]}` returns complete records with current `blockedBy` IDs. If the response cannot fit all records, request the remaining `nextIds` as `ids`. An unknown ID rejects the request. See [Task tools](docs/tool-schema.md) for output budgets, errors and examples.

## Configuration

Configuration is optional. Only user settings are supported. `PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/extensions/pi-todos/config.json` |

Put settings at the root of the JSON object. This example limits the panel to eight lines and changes the shortcut.

```json
{
  "taskContext": true,
  "maxWidgetLines": 8,
  "collapseKey": "alt+t"
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `taskContext` | boolean | `true` | Include a bounded view of earlier unfinished tasks in model requests. Disabling it leaves storage and tool results unchanged. |
| `maxWidgetLines` | integer | `12` | At least 3. Counts the heading and overflow footer. The blank spacer is extra. |
| `collapseKey` | string | `"ctrl+shift+t"` | Lowercase Pi key combination or `"off"` to disable the shortcut. |
| `guidance` | object | `{}` | Override built-in `description`, `promptSnippet` or `promptGuidelines` for `TaskWrite` or `TaskRead`. |

Run `/reload` after edits. Missing fields use defaults. Malformed JSON, unknown keys and invalid values prevent loading. See [Configuration](docs/configuration.md) for shortcut syntax and guidance overrides.

On upgrade, settings migrate from `~/.config/pi-todos/config.json` or `$XDG_CONFIG_HOME/pi-todos/config.json` if the expanded XDG path is absolute. An existing valid new file wins. The extension verifies it before removing the old file. Migration leaves session files untouched and does not convert old task data. Legacy task tools, argument aliases, snapshots and removed settings are unsupported.

## How it works

Each change saves one snapshot on the current branch before updating the live plan. Reads and batches with no net change save nothing. Child and headless sessions have their own state. In SDK sessions, the first task call restores the branch even if the host hasn’t called `bindExtensions()`. Only the foreground terminal session controls the panel.

With `taskContext` enabled, Pi finds the first write whose result is still visible and uses the last snapshot before it. Nested call IDs identify the enclosing tool even if its diagnostic call list is incomplete. Pi places this view after the last compaction summary, or first if there is none. Appending messages leaves this shared prefix intact.

The view includes requirements and progress for work in progress, then summaries of pending tasks. It flags shortened fields and omitted tasks. It adds no periodic reminders or saved reminder messages. See the [task workflow design](docs/task-workflow-plan.md) for the reasoning behind these choices.

## Limitations

- The panel and `/tasks` require an interactive terminal. Task tools also work headlessly. There are no compatibility paths for older hosts.
- Programmatic arrays must have an enumerable element at every index and no extra enumerable string keys. Invalid input is rejected before saving changes. [`LIMITS`](src/pi/schema.ts) defines the input and output bounds.

## Development

Run from the repository root.

```sh
npm run check -w packages/pi-todos
npm test -w packages/pi-todos
npm pack -w packages/pi-todos --dry-run --ignore-scripts --json
git diff --check
```

The workspace pins Pi 1.10.0. [Development](docs/development.md) covers module ownership, isolated fixtures and testing another installed host's execution pipeline and codemode sandbox. Keep [Task tools](docs/tool-schema.md) in sync with `LIMITS`. See the [validation record](docs/validation.md) for measured results. Model compliance and billed token costs require separate live provider evaluation.

## License

[MIT](LICENSE)
