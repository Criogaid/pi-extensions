# Session lifecycle and tools

English · [简体中文](runtime.zh-CN.md)

A [dispatch](../README.md) returns a batch `dispatchId` and session IDs as soon as the batch passes validation and enters the queue. The main agent can keep working. Up to four runs share the available slots across calls.

## Inspect and steer a run

For example, pass the following to `subagent_control` to inspect the last three activities in one session.

```json
{ "action": "peek", "sessions": ["4d6d45bf"], "limit": 3 }
```

A peek returns immediately without collecting a result or stopping work. It shows `dispatchId`, status, elapsed time, turns, context, task and recent activity ordered oldest to newest (`{ type: "text", text }` and `{ type: "tool", name, status, durationMs?, argsPreview?, output? }` in CodeMode, with `omittedActivity` when older items were trimmed). After 15 seconds without a session event, it also reports how long the run has been quiet (`quietMs`). A tool still running can explain the silence. Each call shows its state (`not_started`, `running`, `done` or `failed`), elapsed time when available and the end of its output (up to 2,000 characters while running and 300 characters once finished).

Live tool progress lasts only for that run. Finished sessions report only their run identity and status. A restored session with no live activity appears `idle`; if its history existed only in memory, `peek` includes a diagnostic advising a new session. Explicit `sessions` are deduplicated by first appearance in request order, with unknown IDs reported in place as `UNKNOWN_SESSION`.

`steer` validates all session IDs before sending. An unknown ID returns `UNKNOWN_SESSION` and cancels the batch. Pi sends to each unique target in parallel and collects all outcomes. `steered` lists sessions that accepted the instruction, `skipped` lists idle, finished or stopping sessions, and `failures` lists calls the SDK rejected, such as an extension command that cannot be queued. Retry only the affected sessions. If none accepted the instruction, the error is `STEER_FAILED` when a delivery failed or `NO_RUNNING_SUBAGENTS` when all targets were skipped. Pi delivers instructions after current tool calls and before the next model request. Queued runs receive them after the original task. Continue a finished session with `subagent` and its ID.

An accepted instruction can still go unread if the run ends first. Completion, stop and shutdown wait for in-flight input hooks, discard unread instructions and clear the queue before allowing reuse.

## Collect results

When the main agent ends its reply normally, Pi waits for outstanding work on the branch, including separate dispatches. A single `pi-subagent-result` message carries all unclaimed results into one follow-up, naming each run's `session` and `dispatchId` in its heading (historical records without a `dispatchId` omit it). The tool results and follow-up cards use the collapsed and expanded layouts from Pi's official example.

- Each run is identified by `(dispatchId, session)`. Control actions still target sessions. If batch `d1` on session `A` finishes while the parent is busy and batch `d2` continues session `A` before `d1` is claimed, a default `wait` with `until: "any"` returns both `(d1, A)` (`done`) and `(d2, A)` (`running`). Replays and automatic follow-up messages keep the run's original `dispatchId`.
- Direct `wait` and `stop` render one text block: all run statuses, early-exit reason and target diagnostics come first (flattening line breaks in names and error summaries), followed by `[output <session> <dispatchId>]` bodies (`— partial, not final` when `failed` or `aborted` produced intermediate text). If any body line matches an `[output ...]` heading, all headings in that result gain the smallest unused `#N` suffix while leaving the raw body text unchanged.
- In CodeMode, `wait` and `stop` resolve to `{ reason?, runs }` (`reason` is omitted when `"complete"`). Only `done` carries `output`; `failed` carries `error` and `message`, and `failed` or `aborted` carry `partialOutput` when intermediate text exists (`truncated: true` and `fullOutputPath` when cut at the 50 KiB UTF-8 character cap). Unknown IDs and idle sessions without a run appear in place as `UNKNOWN_SESSION` and `NO_RUN` (`BATCH_FAILED` when multiple explicit targets all fail).
- `wait` with `until: "any"` returns as soon as a target finishes or has an undelivered result. Previously delivered results neither trigger that return nor appear again while another target is unfinished or undelivered.
- `until: "all"` waits for every target. A `timeout` limits only the explicit wait. On expiry the caller gets finished results and the live status of remaining runs, which continue toward automatic delivery.
- Esc ends the parent's wait. Pending and later results are recorded silently until the next parent run. Pi exposes input events to extensions but no message enqueue event. Loading asynchronous input extensions first lets the wait notice intervening messages promptly.

## Restore a session

Pi's `SessionManager` stores each child session file next to the parent file. Its `parentSession` points back to the parent. The parent records a `pi-subagent-session` custom entry per child, so each branch can reopen its sessions on demand. `--no-session` keeps everything in memory. Switching branches (including `/tree`) or shutting down the parent aborts running children and runs their extension shutdown handlers before releasing them.

As in Claude Code and Codex, a subagent's tool scope is fixed at creation. The first run records a digest of the parent's loaded built-ins and project trust. If the runtime changes, for example because the parent stopped loading `codemode`, a continuation fails before any run in that batch starts. Start a new session with the changed settings.

## Choose tools and forward MCP calls

Tool names and `*` patterns match as in Pi's `--tools`. Modifiers starting with `+` or `-` are rejected. For example, `["read", "grep", "mcp__github__*"]` replaces the default list. Both subagent tools stay excluded even with a wildcard.

A subagent starts no MCP server. It uses the parent's MCP tools, whichever
extension provides them, through the parent.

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

## Development and origins

Unit tests mock `createAgentSession` and `AgentSession`. Integration tests use the real Pi SDK, a local MCP server and temporary session files without a model. They cover session lifecycle, queueing, delivery, usage accounting, MCP forwarding and terminal rendering.

The workspace pins Pi 1.10.0. Earlier checks and a real-model smoke run covered the minimum peer version, Pi 1.5.2. Test on Linux and Windows with Node 22 (22.19+) and 24. Symlink tests skip where the OS forbids them, for example on Windows without Developer Mode.

On every Pi upgrade, check [MCP forwarding](../src/pi/mcp.ts). Tool selection and provenance checks depend on Pi's resource tool list and the `<inline:name>` paths Pi assigns to named inline extensions to distinguish parent tools from child registrations.

This package was forked from Pi's official `examples/extensions/subagent` (rendering, usage accounting and the parallel pool) and the session runtime of [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents). It dropped the prompt templates, chain mode and `pi` subprocess runner. Markdown files returned as [agent definitions](agents.md). The old interfaces have no compatibility layer.
