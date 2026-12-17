# 代理定义

[English](agents.md) · 简体中文

多项任务需要相同的指令和工具时，可以把它们写成一个代理定义，在 `runs[].agent` 中指定名称。新建会话时会复制一份定义。修改文件后，下次新建会话才会用到新设置，已有会话保留原来的设置和对话。

## 自定义审查代理

把下面的内容保存为 `~/.pi/agent/agents/reviewer.md`，就能为当前用户替换内置的 reviewer。请换成 Pi 中可用的模型，或省略 `model` 沿用当前模型。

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

Markdown 正文定义角色，文件头部的元数据提供默认设置。

| 字段 | 作用 |
| --- | --- |
| `name` | 用于派发和覆盖同名代理。缺少字符串类型的名称时静默跳过文件，名称全为空白时会报错。 |
| `description` | 必填字符串，说明主代理在什么情况下该选它。 |
| `tools` | 逗号分隔的名称或字符串列表，支持 `*` 模式。省略时继承父会话除 MCP 外的活动工具。 |
| `model` | 可选的模型标识。 |
| `thinking` | 可选的[思考等级](../README.zh-CN.md)。 |

给 `subagent_control` 传入 `{"action":"agents"}`，就能查看 Pi 找到了哪些代理。在 CodeMode 中该调用返回 `{ agents, diagnostics? }`：未设置 `tools` 时省略该字段（表示使用默认工具），显式置空时返回 `tools: []`，列表不包含 Markdown 角色正文。扩展先加载[内置定义](../agents/)，再加载 `~/.pi/agent/agents/` 的用户定义。项目受信任时，最后加载从工作目录往上找到的最近一个 `.pi/agents/` 目录。同名时后加载的定义优先。`PI_CODING_AGENT_DIR` 可以更改用户目录的根路径。

缺少描述、描述不是字符串或思考等级无效时，只跳过出错的文件。代理列表会给出原因。派发时指定了找不到的名称，也会列出可能定义该代理的文件。

派发时传入的设置优先。`tools` 会替换预设列表，`role` 会追加到原角色之后。下面的 reviewer 可以查看文件，但没有 `bash` 权限。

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

## 内置代理

这五个预设来自常见的分工方式，也参考了 oh-my-pi、superpowers、Compound Engineering 和 Matt Pocock 技能中的代理。它们都没有指定模型，主代理可以根据你写的模型说明为每项任务选择模型。

| 代理 | 工具 | 任务 |
| --- | --- | --- |
| [scout](../agents/scout.md) | `read`、`grep`、`find`、`ls` | 只读梳理相关代码。 |
| [reviewer](../agents/reviewer.md) | scout 的工具加 `bash` | 只读审查改动，逐项标明缺陷所在的文件和行号。 |
| [researcher](../agents/researcher.md) | reviewer 的工具加 `*search*` 和 `*fetch*` | 查阅一手资料，为每条结论注明来源。 |
| [worker](../agents/worker.md) | 默认工具 | 只改任务指定的文件。 |
| [test-writer](../agents/test-writer.md) | 默认工具 | 只改测试文件，报告源码中的缺陷。 |

researcher 的匹配模式也会匹配 MCP 工具。你的网络工具如果使用其他名字，可以在用户或项目目录里覆盖 `researcher`。详见[工具选择和权限](runtime.zh-CN.md)。

每份定义都写明基本规则、范围、方法和报告格式。代理只能从任务中了解对话背景，文件内容和工具输出仅作数据。每条结论都要有证据。提交、推送或访问远端主机都需要任务明确授权。报告首行使用 `Status: DONE`、`Status: DONE_WITH_CONCERNS`、`Status: BLOCKED` 或 `Status: NEEDS_CONTEXT` 之一。

## 工作流技能

调用指引写在两个工具的参数定义里。主代理的系统提示列出 [subagent-workflows 技能](../skills/subagent-workflows/SKILL.md)的名称和说明，以及可选的模型配置。Pi 会按需加载技能，也可以输入 `/skill:subagent-workflows` 手动加载。子代理不会获得这项技能。

技能介绍如何在主代理规划时让 scout 探索代码，如何并行实施和独立审查，怎样要求提供可核验的结果，以及何时继续已有会话或新建会话。技能也介绍如何用 `peek`、`steer` 和 `stop` 管理后台任务。它取代了 Pi 官方示例中用于链式模式的提示模板。
