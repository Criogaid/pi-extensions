# @criogaid/pi-todos

English · [简体中文](README.zh-CN.md)

A session task system for [Pi](https://github.com/earendil-works/pi). The model
keeps requirements, current progress, and dependencies in one plan. You inspect
the same plan through a panel above the editor or `/tasks`.

`TaskWrite` applies an ordered batch atomically. `TaskRead` returns bounded
summaries or complete selected tasks. Every change saves one branch snapshot
before publishing live state; reads and net no-ops save nothing. Tasks survive
reload, compaction, and branch navigation, including writes inside codemode.

## Installation

Once published on npm, install with the following command. Until then, use the local installation below.

```sh
pi install npm:@criogaid/pi-todos
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-todos
```

Start a new session. Pi supplies runtime dependencies. Old task tools, argument aliases, snapshots and removed configuration keys are rejected. Configuration path migration does not convert old task data or rewrite or delete existing session files. Use the [current schema](docs/configuration.md#settings) or omit the file.

## Use the plan

Ask the model to track work whose requirements or progress would otherwise be
lost. Initial planning can create several tasks in one call:

```json
{
  "operations": [
    { "action": "create", "task": { "subject": "Reproduce the failure", "description": "Find a failing input and retain it as a regression check", "status": "in_progress" } },
    { "action": "create", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior and pass the regression check" } }
  ]
}
```

Tasks that depend on each other can be written in the same call by naming a
`ref` on the `create` and using it in later operations:

```json
{
  "operations": [
    { "action": "create", "ref": "fix", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior" } },
    { "action": "create", "task": { "subject": "Release", "description": "Tag after the fix lands", "dependsOn": ["fix"] } }
  ]
}
```

The result returns assigned IDs (and echoes each `ref`). Complete one task and start another in the same
`TaskWrite` call:

```json
{
  "operations": [
    { "action": "update", "id": "1", "set": { "status": "completed", "progress": "Regression reproduced" } },
    { "action": "update", "id": "2", "set": { "status": "in_progress", "dependsOn": ["1"] } }
  ]
}
```

Keep requirements in `description` and the latest checkpoint in `progress`.
Supplied fields replace their values; omitted fields stay unchanged. `null`
clears an optional field. `dependsOn: []` removes dependencies, and an explicit
`delete` operation removes a task and references to it. Its outcome lists in
`released` the tasks that depended on it; a task released by several deletes in
one batch is listed once, by the first. Numeric IDs
referenced in a batch must exist before that batch. To link tasks created in the
same batch, put a `ref` on the `create` (`{"action":"create","ref":"a",...}`) and
name it in later `dependsOn`, `update`, or `delete` entries. Missing IDs or invalid
final dependencies reject all operations. There is no enforced scheduling or single-active-task rule.

`TaskRead({})` shows unfinished work. Use `{"scope":"all"}` to include completed
tasks, or `{"view":"details","ids":["1","2"]}` for full records. Follow
`nextAfterId` or `nextIds` to inspect omitted records. Write results already
include a bounded active summary and a next-ready suggestion when available.

## Continuity and inspection

Direct TaskWrite results carry the current active summary. For writes inside
codemode or another wrapper, return or print the write result to retain that
summary in the conversation; use TaskRead if the wrapper omitted it.

When `taskContext` is enabled, requests receive a bounded view of tasks carried
over from before the visible conversation, such as after compaction. The view
uses the last snapshot before the first write whose direct or outer tool result
is still visible. Pi's nested call IDs identify the owning wrapper even when its
diagnostic call list is incomplete. The view sits after the last compaction
summary, or first when there is none, and stays fixed while new messages are
appended, preserving the shared prefix.
In-progress tasks include requirements and progress; pending tasks use summaries.
Shortened fields and omissions are disclosed. There are no periodic reminders or
stored reminder messages.

Completed tasks remain readable and can be reopened. A completed-only plan hides
the panel; `/tasks` still shows it. Starting another run never clears tasks.
Metadata has no hidden-task semantics. Child and headless sessions have separate
state and do not control the foreground panel.

Press `ctrl+shift+t` to collapse or expand the panel. Long lists have a scrolling
window; Pi's tool-output expansion shows the full list. `/tasks` prints all tasks
grouped by status; `/tasks <id>` prints one task's full record. See [display behavior](docs/overlay.md).

## Configuration and limits

Use `~/.pi/agent/extensions/pi-todos/config.json` for user settings. If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Only user settings are supported. Put the settings directly in the root JSON object.

Upgrades automatically migrate `~/.config/pi-todos/config.json` (or `$XDG_CONFIG_HOME/pi-todos/config.json` when `XDG_CONFIG_HOME` is absolute). A valid new configuration takes precedence in the same scope. Automatic cleanup of the old settings happens only after verification.

```json
{
  "taskContext": true,
  "maxWidgetLines": 8,
  "collapseKey": "alt+t"
}
```

Reload after editing. Missing fields use defaults; malformed JSON, unknown keys,
and invalid values stop loading.
See [configuration](docs/configuration.md#settings) for defaults and guidance overrides.

Input limits and output budgets have one owner, [`LIMITS`](src/schema.ts).
[The tool reference](docs/tool-schema.md#bounds) documents those values and
continuation behavior. Change both together when adjusting the contract.
Programmatic arrays must have an element at every index and no extra enumerable
string keys; invalid inputs are rejected before any task changes are saved.

## Development and requirements

Use Node.js 22.19+ and npm 11+. The development host is pinned to Pi 1.10.0;
another installed host's execution pipeline and codemode sandbox can be exercised as described in
[development](docs/development.md), and results are in the [validation record](docs/validation.md). There are no older-host fallback paths.
The panel requires terminal UI; headless sessions retain task functionality.
Do not load another extension registering the same tool names.

Run in the package directory.

```sh
npm run check
npm test
npm pack --dry-run --ignore-scripts --json
git diff --check
```

See [development](docs/development.md) for module ownership, isolated test
fixtures, and testing another installed host. Live model compliance and billed
token costs require a separate provider evaluation; local tests do not prove them.

## License

MIT — see [LICENSE](LICENSE).
