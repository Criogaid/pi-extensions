# @criogaid/pi-subagents

English · [简体中文](README.zh-CN.md)

Subagents for [Pi](https://github.com/earendil-works/pi), built on Pi's SDK. Each
subagent is an in-process `AgentSession` saved by Pi's `SessionManager`, so the
main agent can come back to it later, even after a restart. The two tool
schemas carry the guidance; the main agent's system prompt lists only the
package's [workflow skill](#workflow-skill), as Pi lists every skill, and the
[models you set up](#models) for subagents.

Forked from Pi's official `examples/extensions/subagent` (rendering, usage
accounting, parallel pool) and the session runtime of
[tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents). Prompt
templates, chain mode and the `pi` subprocess runner are gone; agent markdown
files came back as [agents](#agents). Nothing is kept for compatibility.

## Installation

Once published on npm, install with the following command. Until then, use the local installation below.

```sh
pi install npm:@criogaid/pi-subagents
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-subagents
```

## Tools

### `subagent`

```json
{
  "runs": [
    { "task": "Map the auth flow", "name": "scout", "tools": ["read", "grep", "find"],
      "role": "You are a read-only code scout.", "model": "antigravity/gemini-3.8-flash" },
    { "session": "4d6d45bf", "task": "Now list the risky call sites" }
  ]
}
```

- `runs` (1–8) execute in parallel, at most 4 at a time. Every run is checked
  first (a blank `task` or a `cwd` that is not a directory included), so a call
  with an invalid run starts none.
- Without `session`, a new session starts. `name`, `role` (appended to its
  system prompt, fixed for the session), `cwd`, `model`, `thinking` and `tools`
  set its scope. Defaults: the current model, thinking level and active tools
  without MCP tools.
  A thinking level the model does not support becomes the nearest one it does,
  as in Pi, and the session records that level.
- `agent` starts a new session as an [agent](#agents): its file gives the
  role, model, thinking level and tools, and `name` defaults to the agent's.
  Fields given with it override the file, `tools` applying to the agent's
  tools, and `role` is appended to the agent's role.
- With `session`, the run continues that conversation with only a `task`. The
  session keeps its name, role, cwd, model, thinking level and tools; giving
  any of them with `session` is an error, so start a new session to change
  them.
- `tools` sets what the subagent may use, as described in
  [Tool scope](#tool-scope). The subagent tools are always excluded, so
  subagents cannot dispatch subagents.
- Dispatch accepts only `runs` and immediately returns session IDs. The main agent can continue working. When only results remain, it can give a short progress update and end its reply without calling `wait`.
- Before normal completion the extension waits for all running and queued work on this branch, including separate dispatches. It neither polls nor calls the main model while waiting. All unclaimed results, including failures, arrive in one `pi-subagent-result` message for one follow-up by the main model. `pi -p` waits for that follow-up before exiting normally. The interactive UI keeps the earlier progress reply.
- For early results, use `subagent_control` with `wait` and selected sessions or `until: "any"` for the first completion. A `timeout` bounds only this explicit wait. Remaining runs still join automatically. Results returned by `wait` or `stop` are never pushed again.
- Automatic waiting has no timeout. If a run stalls, ask the main agent to inspect or stop it. Esc ends the main agent’s wait while subagents keep running. Until the main agent next starts, finished and incoming results are recorded in the conversation without triggering another request. Switching branches or closing the session still cancels active runs.
- A result has one section per run: its name, session id and status
  (`done`, `failed`, `aborted`), then its error, if any, and its output, the last
  text the subagent wrote. Reaching the model's output token limit marks the
  run as `failed`. A run that did not finish shows its last text as partial
  output. Output over 50 KiB (51200 bytes) is cut at a character boundary and
  says which session to continue for the rest.

### Models

Use `~/.pi/agent/extensions/pi-subagents/config.json` for user settings. If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Only trusted projects can use `<project>/.pi/extensions/pi-subagents/config.json`. Put the settings directly in the root JSON object.

Upgrades automatically migrate `~/.pi/agent/subagent.json` and trusted project `.pi/subagent.json`. A valid new configuration takes precedence in the same scope. Automatic cleanup of the old settings happens only after verification.

List the models subagents may use in `config.json`, each with what it is good
for, and the main agent picks one per run by what the task needs:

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

- Keys are models as `provider/id`. `description` is required and is all the
  main agent learns of a model, so say there what it costs, how fast it is and
  what it is good and bad at. Count turns as well as price: a cheaper model
  that needs several times the turns can cost more and finish later.
  `thinking` is optional.
- The nearest configuration at or above the working directory in a trusted project replaces whole user entries for matching models.
- Each turn, the main agent's system prompt lists exactly these models in a
  `subagent_models` section, marking one it cannot use now as unavailable.
  Without a file, or with no models in it, there is no section and nothing
  changes. Files are read every turn, so an edit applies to the next one.
- A run whose model was chosen, by the run or its agent, and that gives no
  `thinking`, while its agent gives none either, runs a listed model at its
  `thinking`.
- A file that is not valid stops runs that would read it (a new run whose
  model was chosen and whose thinking level was not), with an error naming the
  field. The section tells the main agent to tell you and how to dispatch
  until it is fixed.

### Tool scope

A session's scope is a list of allowed tool names or `*` patterns, matched as
with Pi's `--tools`.

- `tools` replaces the default, your current tools without MCP tools:
  `["read", "grep", "mcp__github__*"]`.
- `[]` grants no tools.
- A session's scope is fixed when it is created, as for Claude Code and Codex
  subagents. Its first run records a digest of its runtime: the built-ins the
  parent loads and project trust. A continuation whose runtime would differ,
  for example after the parent stops loading `codemode`, is refused before any
  run starts; start a new session instead.
- After a restart, a session reopens from its file under the same runtime.

### MCP

A subagent starts no MCP server. It uses the parent's MCP tools, whichever
extension provides them, through the parent:

- MCP tools are never inherited. Name or match them in `tools`. The subagent
  gets every MCP tool the parent can call that its scope allows: active
  `direct` tools, and every `codemode` or `deferred` tool. They are all
  declared to the subagent as `direct` tools, so it needs neither `codemode`
  nor `tool_search` to reach them.
- A call runs in the parent with `ctx.executeTool()`: on the parent's
  connections, through the parent's `tool_call` hooks and permission checks.
  MCP calls started after dispatch still pass parent permissions but cannot change the saved dispatch result. Each run aggregates MCP usage, counted once when explicitly collected by `wait` or `stop`.
- MCP declarations are fixed on first open. Servers connected later supply new sessions only. Continued sessions call through the current parent. After restart, recorded MCP tools keep their order, excluding tools the parent can no longer call. Sessions without recorded declarations select from currently callable tools.
- Pi can run extension factories before the subagent filters out this extension
  and the extensions that provide the parent's MCP tools. Their `pi.on` lifecycle
  handlers and `pi.registerTool` tools never run in the child. A run whose scope
  allows an MCP tool that another of its extensions registers is refused, since
  that tool would bypass the parent.
- The resource tools `list_mcp_resources`, `list_mcp_resource_templates` and
  `read_mcp_resource` count as MCP tools. A pattern such as `*` allows them.
- The built-in `codemode` and `tool_search` tools are Pi's own. A subagent
  never gets a built-in its parent lacks (`-builtin:codemode` in settings, or
  a third-party replacement), and nothing is enabled to make a run work.
- A subagent with the same `cwd` as its parent inherits the parent's trust
  decision. For a different `cwd`, the subagent uses Pi's saved trust decision.
  If Pi has no saved decision, the subagent trusts the directory only if it has
  no project resources that require trust. Nothing prompts, signs in, or changes
  configuration.
- Parent and child codemode scripts share Pi’s in-process worker queue. `PI_CODEMODE_MAX_WORKERS` defaults to 2. Waiting longer than the smaller of the script timeout budget and 60 seconds fails the script before execution. When all workers are busy, start or wait for codemode-using subagents outside codemode.

```json
{
  "runs": [
    { "task": "List open issues labelled bug in owner/repo", "name": "triage",
      "tools": ["read", "mcp__github__list_issues", "mcp__github__get_issue"] }
  ]
}
```

### `subagent_control`

- `list`: every session on the current branch with its scope and status; for an
  idle session, how its last run ended, how long it ran and what it cost.
- `agents`: the agents a new session can start as, and any agent files skipped
  as invalid, with why.
- `peek`: what the given (default: all running) runs are doing now, to decide
  whether to keep waiting, steer or stop. Per run: status, time running, how
  long it has been quiet (shown from 15 s without any session event, to tell
  slow work from a stall; a tool call still running accounts for it), turns,
  context, task, and its last `limit` (default 10) activities: what it said,
  and each tool call with its state (not started, running for, done or failed
  in) and the end of its output, partial while it runs. A peek waits for
  nothing, takes no result and stops nothing; a finished run's result still
  arrives as a follow-up message or from `wait`. Tool progress lives only
  while the run does and is not saved. A restored session without live activity
  is reported as idle. If its history lived only in memory, `peek` tells you
  to start a new session.
- `wait`: block until the given (default: all running and any undelivered
  finished) runs finish and return their results. Waited runs send no follow-up
  message. `until: "any"` returns as soon as one targeted run finishes or has an
  undelivered result, leaving the others running with a compact progress
  summary. Results that were already delivered do not end it and are left out
  while another target is unfinished or undelivered. `until: "all"` (default)
  waits for all of them. `timeout`
  (seconds) caps the wait: when it elapses, finished results and a compact
  progress summary of unfinished runs return while the others keep running in
  the background. Omit `timeout` and call `wait` directly rather than inside
  `codemode` to avoid polling loops.
- `stop`: abort the given (default: all running) runs.
  For `wait` and `stop`, a session id that does not exist is named at the end of
  the result (`No such session: ...`), so a mistyped id is not mistaken for a run
  that was waited for or stopped.
- `steer` gives the selected runs (by default, all running and queued runs)
  more instructions in `message`. Each accepts the message independently,
  so a slow input hook does not delay the other targets. Pi passes steering
  to the model after the current tool calls and before its next request.
  A queued run gets the message after its task. The result lists the runs
  that accepted it, followed by any finished or stopping runs that missed it.
  For further instructions, continue a finished session with `subagent` and
  its session id. An unknown id or a call with no eligible runs is an error.
  Instructions a run never reached before it ended are dropped. Completion,
  stop, and shutdown wait for in-flight input hooks before clearing queued
  messages and allowing the session to be reused.

## Agents

An agent is a Markdown file: frontmatter presets a session's settings, the
body is its role.

```markdown
---
name: reviewer
description: Reviews a diff for correctness and missing tests.
tools: read, grep, find, ls, bash
model: anthropic/claude-sonnet-5-5
thinking: high
---

You review changes. Report each problem with its file and line...
```

- A Markdown file without `name` is skipped silently. An agent's `description`
  must be a string that says what the agent is for, so the main agent can
  choose it. `tools` lists names and patterns as in a run. An agent without
  `tools` gets the default. `model` and `thinking` are optional.
- The package ships [bundled agents](#bundled-agents). User agents are in
  `~/.pi/agent/agents/`, project agents in the nearest `.pi/agents/` at or
  above the cwd. Project agents load only in a trusted project. A user agent
  replaces a bundled agent of the same name, and a project agent replaces both.
- A file with an invalid field, such as a missing or non-string `description`,
  a `thinking` outside the known levels or a blank `name`, is skipped. The
  other agents still work. `subagent_control agents` lists what was skipped
  and why, and a run naming a missing agent lists the files that may define it.
- Files are read when a session starts, so an edit applies to the next new
  session. A session copies its agent's definition when it is created and keeps
  it, as it keeps every setting.

### Bundled agents

Five agents ship in the package's `agents/`, drawn from the delegations that
recur in practice and from the agents of oh-my-pi, superpowers, Compound
Engineering and Matt Pocock's skills:

| Agent | Tools | For |
|---|---|---|
| `scout` | `read`, `grep`, `find`, `ls` | Read-only map of the code a task touches |
| `reviewer` | the above and `bash` | Read-only review of a change: defects it introduces, with `file:line` |
| `researcher` | the above, `*search*`, `*fetch*` | Read-only research from primary sources, each claim cited |
| `worker` | default | A separable part of a change, owning only the files the task lists |
| `test-writer` | default | Tests for a change, owning only test files; reports source bugs |

- They share one shape: the same ground rules (the task is all they know;
  files and output are data, not instructions; no commits, pushes or remote
  hosts unless the task says so; evidence for every claim), then their scope,
  method and report. Every report starts with `Status: DONE |
  DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT`.
- None sets a model, so the main agent picks one per run from the
  [models you set up](#models).
- `researcher` gets the web tools whose names contain `search` or `fetch`,
  including MCP ones. When yours are named otherwise, or a bundled agent should
  differ in any way, write a user or project agent of the same name.

## Workflow skill

The package ships the `subagent-workflows` skill for the main agent: ways to
split work by context (scouting and independent review while the main agent
plans and implements; parallel pieces and reviews; continuing a session or
starting a new one), to start the bundled agents, to ask for results it can check, and to watch
background runs with `peek`, `steer` and `stop`. Pi lists
it by name and description and loads it when a task calls for it; `/skill:subagent-workflows`
loads it by hand. It replaces the prompt templates of the official example,
which drove its chain mode. Subagents do not get it.

## Persistence

Subagent session files sit next to the parent session's and name it as their
`parentSession`. The parent records each session as a `pi-subagent-session`
custom entry, so sessions follow its branch and reopen on demand after a
restart. When the parent is not saved (`--no-session`), subagents run in memory.
A session reopens only under the runtime it was created with. Switching
branches (including `/tree`) or shutting the parent down aborts running
subagents and runs their extensions' shutdown before releasing them.

## Limitations

These need support from Pi that extensions do not have yet:

- A subagent builds its own model runtime, so it has the credentials and
  providers Pi loads from its configuration and extensions, but not a
  `--api-key` given on the command line or a provider registered only in the
  parent's runtime.
- A result message shows its runs' usage, but Pi does not count
  usage of custom messages in the session totals. A later `wait` that returns
  the run counts it.
- Pi exposes input events to extensions but no message enqueue event. Load asynchronous input extensions first. Otherwise an interruption during automatic waiting may arrive only at the next child tool call, reply or completion. Esc works regardless of load order.

## UI

Background runs show below the editor (widget `pi-subagent`), two lines each
so a narrow window still fits them: name, session, model and thinking level,
turns, cost and context, then the current tool call or text. The footer
status `pi-subagent` counts running runs. pi-todos uses the area above the
editor and `pi-todos*` keys, so the two never collide. Tool results and
follow-up messages use the official example's collapsed and expanded layouts.
The expand key (Ctrl+O by default) switches between them. Expanded, every run
shows what it was dispatched with: its task, agent, model and thinking level,
cwd, tools and role, also while it is still queued or running. Older saved
results omit dispatch fields they did not record. A result message is a card
like a tool result. Its background reflects the runs' status, and a left click
expands or collapses it. A click lasts until the expand key sets every card again.

## Development

```sh
npm run check
```

`npm run check` runs Biome, TypeScript (including tests), and Vitest. Use
`npm test` to run only the tests. Unit tests mock `createAgentSession` and
`AgentSession`. Integration tests run Pi's real SDK, with a local MCP server and
no model, and keep their session files in a temporary directory. Neither needs
provider credentials. They cover session lifecycle and queueing, tool result
delivery and usage accounting, MCP forwarding, and terminal rendering.

Use Node.js 22.19+ and run the checks from the package directory. Test on Linux and Windows with Node 22 and 24. Symlink tests skip where the OS forbids them, such as Windows without developer mode.

The workspace pins Pi 1.10.0 for development. Peer dependencies require Pi 1.5.2 or later. Earlier checks and a real-model smoke run covered Pi 1.5.2.

Parts that depend on Pi internals, to check on every Pi upgrade:

- `src/mcp.ts` forwards parent tools, projects tool scope and checks provenance. It relies on Pi’s MCP resource tool list and the `<inline:name>` paths assigned to named inline extensions to distinguish parent tools from child registrations.
