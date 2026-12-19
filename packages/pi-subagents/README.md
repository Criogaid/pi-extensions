<div align="center">
  <h1>pi-subagents</h1>
  <p>
    <strong>Delegate independent tasks in <a href="https://github.com/earendil-works/pi">Pi</a> and keep working while they run.</strong><br />
    Watch each subagent below the editor, send it a correction or return to its conversation after a restart.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Parallel work** — Start up to eight tasks per call. Four can run at once, and the rest wait for a slot.
- **Reusable sessions** — Give each subagent its own model, tools, role and working directory. Continue by session ID when the same context will help.
- **Live controls** — Inspect recent activity, steer a running task or collect the first result while the others continue.
- **Automatic delivery** — Pi collects outstanding results across calls on the current branch and gives the main agent one follow-up.

## Installation

This package is not yet on npm. It requires Pi 1.5.2+ and Node.js 22.19+; an older Pi stops at load with an error stating this. To install from source, use Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-subagents
```

Start a new Pi session. The bundled agents work with your current model without a configuration file.

## Quick start

In a checkout with an uncommitted login change, ask Pi to split the investigation.

> Run two subagents in parallel. Have scout trace login from the HTTP handler to session creation and reviewer check the current diff for missing expiry checks. Combine their findings with file and line references.

Two runs appear below the editor. The footer counts active runs. When both finish, Pi shows their results together and the main agent can compare the evidence.

## Usage

### Split an investigation

A new subagent gets its task without the parent conversation. Include the files, constraints and evidence you need. For parallel edits, give each worker a separate set of files.

| Bundled agent | Use it for |
| --- | --- |
| `scout` | Map a code path without editing it. |
| `reviewer` | Identify defects introduced by a diff and report `file:line`. |
| `researcher` | Check primary sources and cite each claim. |
| `worker` | Implement a change in the files you assign. |
| `test-writer` | Write tests and report source defects without editing production code. |

Load `/skill:subagent-workflows` for help splitting work, checking reports and deciding when to reuse a session. See [Agent definitions](docs/agents.md) for tool lists, report formats and a Markdown preset you can customize.

### Check a quiet run and correct its scope

> Check what the reviewer is doing. If it is still working, ask it to check expired tokens too. Leave the scout running.

Each run uses two lines below the editor. The first shows the name, session ID, model, thinking level, turns, cost and context. The second shows the current tool call or text. The `pi-subagent` widget and footer key are separate from the `pi-todos*` keys used above the editor by [pi-todos](https://github.com/Criogaid/pi-extensions/tree/main/packages/pi-todos).

Press Ctrl+O (Pi's default expand key) to inspect the original task, agent, model, thinking level, directory, tools and role, even while queued. Older results show only the fields they saved. Result cards use a background color for status. Left-click a card to toggle it individually until the next global toggle.

### Get an early answer or return later

> As soon as one investigation finishes, show me its findings. Let the rest finish in the background.

Normally the main agent can finish its reply with a progress update. Pi then waits automatically. Ask for an early result if you need it to decide the next step. Esc interrupts the wait and leaves subagents running. Switching branches or closing the parent cancels them.

To follow up, ask Pi to continue a specific session, for example “Continue scout session `4d6d45bf` and list the risky call sites.” Use the ID shown in your run. Start a new session to change its model, tools or other settings.

## Tool reference

### `subagent`

```json
{
  "runs": [
    { "agent": "scout", "task": "Trace login from the HTTP handler to session creation. Cite file and line." },
    { "agent": "reviewer", "task": "Review the current login diff for missing expiry checks. Cite file and line." }
  ]
}
```

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `runs` | object[] | Yes | The only top-level parameter. Submit 1–8 runs. |
| `runs[].task` | string | Yes | Nonblank instructions including the context needed for this run. |
| `runs[].session` | string | No | Continue an idle session on this branch. Supply only `task` with it. |
| `runs[].agent` | string | No | Start from a named Markdown definition. |
| `runs[].name` | string | No | Display label. Defaults to the agent name or a preview of the task. |
| `runs[].role` | string | No | Append instructions after the agent's role in the session's system prompt. |
| `runs[].cwd` | string | No | Existing directory, resolved from the parent's working directory. Defaults to that directory. |
| `runs[].model` | string | No | `provider/id` or a unique model ID. Defaults to the agent's model, then the current model. |
| `runs[].thinking` | string | No | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Pi records the nearest supported level. |
| `runs[].tools` | string[] | No | Replace the preset with tool names or `*` patterns. Defaults to the parent's active non-MCP tools if no preset specifies tools. `[]` grants none. |

Pi checks the entire batch before starting it. A blank task, invalid directory or duplicate continuation prevents every run from starting and returns an `isError` result with a stable `error` code and `message` (host validation and pre-aborted calls still reject). Success generates one opaque `dispatchId` shared by every run started in that call—continued sessions keep their `session` ID and receive the new batch's `dispatchId`—and returns session IDs immediately in input `runs` order (`{ dispatchId, sessions }` in CodeMode). For example, mix a new run and a continuation by substituting an available model and an existing ID below. `name` is just a label. Use `agent` to load a preset.

```json
{
  "runs": [
    { "task": "Map the auth flow", "name": "scout", "tools": ["read", "grep", "find"],
      "role": "You are a read-only code scout.", "model": "antigravity/gemini-3.8-flash" },
    { "session": "4d6d45bf", "task": "Now list the risky call sites" }
  ]
}
```

```text
Started 2 background runs (dispatchId d1a2b3c4)
- scout: session 8f3e19a0
- researcher: session 4d6d45bf

Unclaimed results arrive together when you end your turn. Use subagent_control to wait early.
```

Each run is identified by `(dispatchId, session)`. Direct `wait` and `stop` list every target's status, early-exit reason and target diagnostics first, followed by `[output <session> <dispatchId>]` bodies (`partial, not final` when `failed` or `aborted` produced intermediate text). In CodeMode, only `done` carries `output`; `failed` carries `error` and `message`, and `failed` or `aborted` carry `partialOutput` only when intermediate text exists. Hitting the model's output token limit counts as failure (`OUTPUT_TOKEN_LIMIT`). Text over 50 KiB (51,200 bytes) per run keeps its opening, cut on a whole UTF-8 character boundary. The full text is saved to a temporary file whose path the direct text names and CodeMode returns as `fullOutputPath` beside `truncated: true`; the session can also be continued.

### `subagent_control`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | Yes | `list`, `agents`, `peek`, `steer`, `wait` or `stop`. |
| `sessions` | string[] | No | Target session IDs. Omit for the action's default selection. |
| `message` | string | For `steer` | Nonblank instructions for the selected runs. |
| `limit` | integer | No | `peek` shows 1–50 recent activities per run, default 10. |
| `until` | string | No | `wait` for `all` (default) or `any` targeted run. |
| `timeout` | integer | No | Limit an explicit wait to 1–3,600 seconds. Default is unlimited. |

| Action | Default selection and result |
| --- | --- |
| `list` | All sessions on this branch (`{ sessions }` in CodeMode), with scope, current `status` (`queued`, `running` or `idle`) and active `dispatchId`. Idle sessions include `last` (`dispatchId`, `status`, `durationMs`, `cost`) when available. |
| `agents` | Available presets and diagnostics for invalid files (`{ agents, diagnostics? }`), without role bodies. |
| `peek` | Active runs (`{ runs }`), with chronological `activity` (`text` and `tool` items), timing, quiet duration and output tails. Finished sessions report identity and status only. Leaves results available for delivery. |
| `steer` | Running and queued tasks. `steered` lists accepted instructions, `skipped` lists finished or stopping sessions, and `failures` lists unconfirmed deliveries. An unknown ID cancels the whole request before sending. |
| `wait` | Active runs and undelivered results (`{ reason?, runs }`). An early return (`reason`: `any`, `timeout` or `interrupted`) includes finished results alongside still-running targets. |
| `stop` | Abort active runs and return their final `{ reason?, runs }` statuses. |

For example, send a correction to one session, then wait up to 30 seconds for the first available result across sessions.

```json
{ "action": "steer", "sessions": ["4d6d45bf"], "message": "Also check expired tokens." }
```

```json
{ "action": "wait", "until": "any", "timeout": 30 }
```

Call `wait` directly outside codemode. Omit `timeout` to wait without polling. Explicit `sessions` on `list`, `peek`, `wait` and `stop` deduplicate by first appearance and keep request order, reporting `UNKNOWN_SESSION` (`no such session`) or `NO_RUN` (`no run` on `wait` and `stop`) in place (`BATCH_FAILED` when multiple explicit targets all fail). A run that ends as `failed` or `aborted` is a valid run status, not a control failure. Neither `wait` nor `stop` causes returned results to be pushed again. See [Session lifecycle and tools](docs/runtime.md) for delivery, multi-run attribution, interruptions and MCP forwarding.

## Configuration

Model settings are optional. `PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/extensions/pi-subagents/config.json` |
| Trusted project | `<project>/.pi/extensions/pi-subagents/config.json` |

Put `models` at the root. Replace these example IDs and descriptions with models and tradeoffs you know. Include speed, cost, strengths and weaknesses. A cheaper model that needs more turns may cost more overall.

```json
{
  "models": {
    "antigravity/gemini-3.8-flash": {
      "description": "Fast and cheap. Good for bulk reading, mapping code, summarizing logs. Misses subtle bugs.",
      "thinking": "low"
    },
    "anthropic/claude-opus-5-5": {
      "description": "Strongest reasoning. Use for reviews, tricky debugging, design calls where a wrong answer is costly.",
      "thinking": "high"
    }
  }
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `models` | object | `{}` | Candidate models keyed by `provider/id`. |
| `models.<provider/id>.description` | string | Required per entry | Nonblank advice the main agent uses to choose a model. |
| `models.<provider/id>.thinking` | string | Current level | Used when the run or agent selects this model and neither specifies a level. An explicit run level takes priority over the agent's. |

Pi reads the files each turn. In trusted projects the nearest configuration at or above the parent's working directory replaces entire user entries for matching models. Other user entries remain. Upgrades migrate `~/.pi/agent/subagent.json` and trusted project `.pi/subagent.json`. A valid new file wins in its scope. Cleanup follows verification.

With `subagent` active, the `subagent_models` system prompt section lists configured models and marks unavailable ones. An empty list adds no section. If a file is invalid, Pi tells the main agent which field failed and how to notify you. Until fixed, inherit the current model or specify a thinking level with the selected model. New runs that need the invalid file for a default fail.

## How it works

Each child is an in-process Pi SDK `AgentSession`. Pi saves it alongside its parent and can reopen it on the same branch after a restart. With `--no-session`, both live only in memory. Settings stay fixed. A change to project trust or the parent's loaded built-ins can require a new session.

Before normal completion Pi waits for queued and running tasks without polling or calling the main model. All unclaimed results, including failures, arrive in one `pi-subagent-result` message. The interactive UI keeps the earlier progress reply. `pi -p` waits for the follow-up before exiting normally.

## Limitations

- Automatic waiting has no timeout. Ask Pi to inspect or stop a stalled run. After Esc, results enter the conversation without triggering a request until the main agent starts again.
- Subagents cannot dispatch other subagents. MCP tools require an explicit name or pattern and run through the parent's permissions. Shared codemode workers can run out of slots. See [runtime details](docs/runtime.md).
- Children use credentials and providers loaded from Pi configuration and extensions. A CLI `--api-key` or a provider registered only in the parent runtime is unavailable.
- Result messages display usage. Pi excludes custom messages from session totals. A later `wait` that returns the run counts its usage.
- Load asynchronous input extensions first. Otherwise an interruption during automatic waiting can be delayed until the next child tool call, reply or completion. Esc works in either order.

## Development

Run from the repository root.

```sh
npm run check -w packages/pi-subagents
npm test -w packages/pi-subagents
git diff --check
```

The first command runs Biome, TypeScript (including tests) and Vitest. The second runs just the tests. Neither needs provider credentials. See [runtime notes](docs/runtime.md) for test coverage, Pi upgrade checks and the original implementations.

## License

[MIT](LICENSE)
