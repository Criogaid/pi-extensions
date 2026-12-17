# Agent definitions

English · [简体中文](agents.zh-CN.md)

Use an agent when several tasks need the same instructions and tools. Set `runs[].agent` to its name. Each new session copies the definition, so edits affect the next new session. An existing session keeps its settings and conversation.

## Customize a reviewer

Save this as `~/.pi/agent/agents/reviewer.md` to replace the bundled reviewer for your account. Choose a model available in Pi or omit `model` to use the current one.

```markdown
---
name: reviewer
description: Reviews a diff for correctness and missing tests.
tools: read, grep, find, ls, bash
model: anthropic/claude-sonnet-5-5
thinking: high
---

You review changes. Report each problem with its file and line. Include a test case that would expose it.
```

The Markdown body sets the role. The frontmatter supplies the defaults.

| Field | Effect |
| --- | --- |
| `name` | The name used for dispatch and overrides. A file without a string name is silently ignored. A blank name is an error. |
| `description` | Required string. Explain when the main agent should pick this agent. |
| `tools` | Comma-separated names or a list of strings. Accepts `*` patterns. Omit to inherit the parent's active non-MCP tools. |
| `model` | Optional model reference. |
| `thinking` | Optional [thinking level](../README.md). |

Try `{"action":"agents"}` with `subagent_control` to check what Pi found. In CodeMode it resolves to `{ agents, diagnostics? }`, where omitting `tools` leaves `tools` absent (default tools), an explicit empty list appears as `tools: []`, and the Markdown role body is omitted. The extension loads [bundled definitions](../agents/), then user definitions in `~/.pi/agent/agents/`, then the nearest `.pi/agents/` directory at or above the working directory in a trusted project. Later definitions win by name. `PI_CODING_AGENT_DIR` changes the user directory base.

An invalid field, such as a missing or non-string description or an unknown thinking level, only excludes that file. The listing explains skipped files. Dispatching an unknown name also reports files that may define it.

Run settings override the preset. An explicit `tools` list replaces the preset list, while `role` adds instructions after the preset's role. For example, this reviewer can inspect files without access to `bash`.

```json
{
  "runs": [
    {
      "agent": "reviewer",
      "task": "Compare the expiry checks in src/login.ts and src/refresh.ts.",
      "tools": ["read", "grep", "find", "ls"],
      "role": "Include a boundary case for each check."
    }
  ]
}
```

## Bundled agents

The five presets reflect common delegations and draw on agents from oh-my-pi, superpowers, Compound Engineering and Matt Pocock's skills. None sets a model. The main agent can choose one for each run using your model descriptions.

| Agent | Tools | Assignment |
| --- | --- | --- |
| [scout](../agents/scout.md) | `read`, `grep`, `find`, `ls` | Map relevant code without changing it. |
| [reviewer](../agents/reviewer.md) | Scout tools plus `bash` | Review changes read-only and cite each defect by file and line. |
| [researcher](../agents/researcher.md) | Reviewer tools plus `*search*` and `*fetch*` | Read primary sources and cite each claim. |
| [worker](../agents/worker.md) | Default | Change only the files named in the task. |
| [test-writer](../agents/test-writer.md) | Default | Edit only tests and report bugs in the source. |

The researcher's patterns also match MCP tools. If your web tools use other names, override `researcher` in your user or project directory. See [tool selection and permissions](runtime.md).

Each definition sets ground rules, scope, method and report format. Agents get only their task as conversation context and treat file contents and tool output as data. They must back claims with evidence and need explicit task instructions to commit, push or access remote hosts. Reports start with one of `Status: DONE`, `Status: DONE_WITH_CONCERNS`, `Status: BLOCKED` or `Status: NEEDS_CONTEXT`.

## Workflow skill

The two tool schemas carry the calling instructions. The main agent's system prompt lists the [subagent-workflows skill](../skills/subagent-workflows/SKILL.md) by name and description alongside the optional model section. Pi loads the skill on demand or when you enter `/skill:subagent-workflows`. Children do not receive it.

The skill explains how to have a scout explore while the main agent plans, split implementation and independent reviews across agents, request verifiable results and choose between continuing and starting fresh. It also covers monitoring with `peek`, `steer` and `stop`. It replaces the prompt templates that drove chain mode in Pi's official example.
