# @criogaid/pi-subagents

[English](README.md) · 简体中文

基于 [Pi](https://github.com/earendil-works/pi) SDK 的子代理。每个子代理都是进程内的 `AgentSession`，由 Pi 的 `SessionManager` 保存，重启后主代理仍可继续之前的会话。使用指引写在两个工具的参数定义中。主代理的系统提示只列出本包的[工作流技能](#工作流技能)和你为子代理[配置的模型](#模型配置)。

渲染、用量统计和并发池源自 Pi 官方的 `examples/extensions/subagent`，会话运行机制源自 [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)。扩展移除了提示模板、链式模式和 `pi` 子进程执行器，重新引入了 Markdown [代理定义](#代理定义)，不保留旧接口兼容层。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-subagents
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-subagents
```

## 工具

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

- `runs` 一次接受 1–8 个任务，最多同时运行 4 个。所有任务先统一校验。任一任务无效（如 `task` 为空白或 `cwd` 不是目录），整批都不会启动。
- 省略 `session` 即新建会话。用 `name`、`role`（追加到系统提示并在会话中固定）、`cwd`、`model`、`thinking` 和 `tools` 设定范围。默认沿用当前模型、思考等级和除 MCP 外的活动工具。若模型不支持指定等级，Pi 会选择并记录最接近的可用等级。
- `agent` 按[代理定义](#代理定义)新建会话，从文件读取角色、模型、思考等级和工具，`name` 默认使用代理名称。同传字段优先，`tools` 作用于代理的工具集，`role` 追加到原角色之后。
- 指定 `session` 续跑时只能再传 `task`。会话保留名称、角色、工作目录、模型、思考等级和工具。重复传入这些字段会报错，需改动时请新建会话。
- `tools` 决定[工具范围](#工具范围)。子代理工具始终排除，因此不能递归派发。
- 启动只接受 `runs`，立即返回各任务的会话 ID。主代理 可以继续调用工具、做自己的工作。
  如果只剩下等结果，主代理 可以简短说明进度，结束这次回复，无需调用 `wait`。
- 主代理 准备正常结束时，插件会等当前分支所有在跑和排队的任务完成，包括分多次启动的任务。
  等待期间不轮询，也不向主模型发请求。插件把尚未领取的结果（包括失败）合成一条
  `pi-subagent-result` 消息，让主模型继续处理一次。`pi -p` 也会等到这次处理结束再正常退出。
  交互界面仍会显示之前的进度回复。
- 要提前拿到一部分结果，可以用 `subagent_control` 的 `wait` 指定会话，或传
  `until: "any"` 先拿最早完成的结果。`timeout` 只限制这次显式等待，剩下的任务仍会自动汇合。
  `wait` 或 `stop` 已经返回的结果不会重复推送。
- 自动等待没有超时。任务卡住时可以插话让主代理 检查或停止它。按 Esc 会结束主代理 的等待，
  子任务会继续运行。在下一次主代理 启动前，已完成和稍后到达的结果都只写入对话，
  不会自动触发新请求。切换分支或关闭会话仍会取消运行中的子任务。
- 结果按任务分段，列出名称、会话 ID、状态（`done`、`failed`、`aborted`）、可能的错误和子代理最后输出的文本。达到模型输出 token 上限视为 `failed`。未完成时最后的文本标为部分输出。超过 50 KiB（51200 字节）时按字符边界截断，并提示续跑哪个会话获取其余内容。

### 模型配置

用户配置文件为 `~/.pi/agent/extensions/pi-subagents/config.json`。设置了 `PI_CODING_AGENT_DIR` 时，用它替换路径中的 `~/.pi/agent`。仅受信任的项目可使用 `<project>/.pi/extensions/pi-subagents/config.json`。配置项直接写在 JSON 根对象中。

升级时会自动迁移 `~/.pi/agent/subagent.json` 和受信任项目的 `.pi/subagent.json`。同一范围内已有的有效新配置优先，验证通过后才会自动清理旧配置。

在 `config.json` 列出候选模型及各自的特长，主代理按任务需要选择模型。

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

- 键为 `provider/id`。`description` 必填，是主代理了解模型的唯一说明。建议写明成本、速度、强项和弱项。估算成本时也要考虑轮数，单价低但需要多轮的模型可能更贵、更慢。`thinking` 可省略。
- 受信任项目从工作目录逐级向上查找最近的配置，同一模型的项目条目整体替换用户条目。
- 每轮主代理的系统提示都在 `subagent_models` 中列出这些模型，当前不可用的会标明。无配置文件或无模型时省略该段，行为不变。每轮重新读取文件，修改在下一轮生效。
- 如果任务或代理选定了模型，但两者都没指定思考等级，则使用该模型条目的 `thinking`。
- 无效配置会阻止需要读取它的运行（指定模型但未指定思考等级的新会话），错误会指出字段。系统提示会要求主代理通知你，并说明修复前如何派发。

### 工具范围

会话允许的工具以名称或 `*` 模式列出，匹配规则同 Pi 的 `--tools`。

- `tools` 替换默认工具集（当前工具去掉 MCP），例如 `["read", "grep", "mcp__github__*"]`。
- `[]` 表示不授予任何工具。
- 与 Claude Code 和 Codex 的子代理一样，会话创建时即固定范围。首次运行记录父会话加载的内置工具及项目信任状态的摘要。如果续跑时环境变化，例如父会话已停用 `codemode`，整批任务会在启动前被拒绝。请新建会话。
- 重启后可在相同运行环境下从文件重新打开会话。

### MCP

子代理不启动 MCP 服务器。无论由哪个扩展提供，MCP 工具都通过父会话调用。

- MCP 工具不会自动继承，需在 `tools` 中指定名称或匹配模式。子代理获得范围内父会话可调用的活动 `direct` 工具和全部 `codemode`、`deferred` 工具。它们对子代理都声明为 `direct`，无需通过 `codemode` 或 `tool_search` 调用。
- 调用由父会话的 `ctx.executeTool()` 执行，使用父连接并经过父会话的 `tool_call` 钩子和权限检查。
  派发结束后发起的 MCP 调用仍经过父会话的权限检查，但不会追加到已经保存的派发结果。
  子运行统一汇总 MCP 工具用量，显式 `wait` 或 `stop` 领取时只计入一次。
- 会话首次打开时固定 MCP 工具声明。之后连上的服务器只给新会话提供工具。
  续跑仍通过当次父会话派发调用。重启后恢复子会话记录中的 MCP 工具和顺序，
  去掉父会话当前无法调用的工具。没有记录过声明的会话按当前可调用工具选择。
- Pi 可能先执行扩展工厂，再由子代理过滤本扩展和提供父 MCP 工具的扩展。这些扩展的 `pi.on` 生命周期处理器和 `pi.registerTool` 工具不会在子会话运行。子会话其他扩展若注册了范围内的同名 MCP 工具，可能绕过父会话，因此该运行会被拒绝。
- 资源工具 `list_mcp_resources`、`list_mcp_resource_templates` 和 `read_mcp_resource` 也属于 MCP，可用 `*` 等模式允许。
- `codemode` 和 `tool_search` 是 Pi 内置工具。父会话缺少的内置工具（如设置中有 `-builtin:codemode` 或使用第三方替代工具）不会提供给子代理，也不会为运行自动启用。
- `cwd` 相同时继承父会话的信任决定。目录不同时使用 Pi 保存的决定。没有记录时，仅在目录没有需要信任的项目资源时才信任。不会弹窗、登录或更改配置。
- 父会话和子代理的 codemode 脚本共享 Pi 的进程内 worker 队列，
  `PI_CODEMODE_MAX_WORKERS` 默认为 2。等待空闲 worker 的时间超过 Pi 的上限
  （脚本超时预算与 60 秒中的较短者）时，脚本会失败，不会开始执行。若所有 worker 都已占用，
  请在 codemode 外启动或等待同样使用 codemode 的子代理。

```json
{
  "runs": [
    { "task": "List open issues labelled bug in owner/repo", "name": "triage",
      "tools": ["read", "mcp__github__list_issues", "mcp__github__get_issue"] }
  ]
}
```

### `subagent_control`

- `list` 列出当前分支所有会话的范围和状态。空闲会话还显示上次运行的结束状态、耗时与费用。
- `agents` 列出新会话可选的代理，以及因无效而跳过的文件和原因。
- `peek` 查看指定任务（默认所有运行中的任务），便于决定继续等待、追加指令或停止。每项显示状态、运行时长、静默时长（连续 15 秒无会话事件后显示，工具仍在运行也可能导致静默）、轮数、上下文、任务和最近 `limit` 条活动（默认 10 条）。活动包括回复、工具调用状态（未开始、运行中及耗时、成功或失败及耗时）与输出末尾，运行时显示部分输出。查看不会等待、领取结果或停止任务。已完成的结果仍由后续消息或 `wait` 返回。工具进度仅在运行期间保留，不会保存。恢复后没有实时活动的会话显示为空闲。若历史只存在于内存，`peek` 会提示新建会话。
- `wait` 等待并返回指定任务的结果，默认包括所有运行中和已完成但尚未送达的任务。已领取的结果不再另发消息。`until: "any"` 在任一目标完成或有未领取结果时立即返回，并附上其他任务的简短进度。只要还有目标未完成或未送达，已送达的结果不会结束等待，也不重复返回。`until: "all"`（默认）等待所有目标。`timeout` 按秒限制本次等待，到期返回已完成结果和未完成任务的进度，其他任务继续在后台运行。为避免轮询，建议省略 `timeout`，在 `codemode` 外直接调用 `wait`。
- `stop` 中止指定任务，默认全部运行中的任务。`wait` 和 `stop` 会在结果末尾列出不存在的 ID（`No such session: ...`），避免误以为输错的任务已被等待或停止。
- `steer` 通过 `message` 向指定任务（默认所有运行中和排队中的任务）追加指令。各任务独立接收，慢速输入钩子不会拖延其他任务。Pi 在当前工具调用结束后、下次模型请求前送达指令。排队任务在原任务之后收到指令。结果先列出接收成功的任务，再列出因已完成或正在停止而错过的任务。继续已完成任务需用 `subagent` 和会话 ID。未知 ID 或没有可接收任务会报错。运行结束前未送达的指令会被丢弃。完成、停止或关闭时会等待进行中的输入钩子结束，再清空队列并允许复用会话。

## 代理定义

每个代理是一个 Markdown 文件，开头的元数据预设会话参数，正文定义角色。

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

- 缺少 `name` 的文件会被静默跳过。`description` 必须是说明用途的字符串，便于主代理选择。`tools` 与任务使用相同的名称和模式，省略时使用默认工具集。`model` 和 `thinking` 可选。
- 除[内置代理](#内置代理)外，用户代理放在 `~/.pi/agent/agents/`，项目代理放在工作目录或其上级最近的 `.pi/agents/`。仅加载受信任项目的代理。同名时项目优先于用户，用户优先于内置。
- 缺少 `description`、描述不是字符串、`thinking` 不属于已知等级或 `name` 为空白等情况会跳过该文件，不影响其他代理。`subagent_control agents` 列出跳过的文件和原因。任务指定不存在的代理时会列出可能定义它的文件。
- 文件在新建会话时读取，修改从下一次新建会话起生效。已创建的会话保留自己的定义副本和全部设置。

### 内置代理

包内 `agents/` 提供五个常用代理，参考了实际派发任务和 oh-my-pi、superpowers、Compound Engineering 及 Matt Pocock 技能中的代理。

| 代理 | 工具 | 用途 |
|---|---|---|
| `scout` | `read`、`grep`、`find`、`ls` | 只读梳理任务涉及的代码 |
| `reviewer` | 上述工具加 `bash` | 只读审查改动，按 `file:line` 报告引入的缺陷 |
| `researcher` | 上述工具加 `*search*`、`*fetch*` | 只读查阅一手资料，逐条引用来源 |
| `worker` | 默认 | 完成可独立实施的一部分改动，仅负责任务列出的文件 |
| `test-writer` | 默认 | 仅修改测试文件，为改动编写测试并报告源码缺陷 |

- 代理定义先写共同规则，再写范围、方法和报告。代理只知道任务本身，文件和输出仅作数据，未经任务授权不得提交、推送或访问远端，每项结论都要提供证据。报告以 `Status: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT` 开头。
- 内置代理不指定模型，由主代理从[模型配置](#模型配置)按任务选择。
- `researcher` 可调用名称中含 `search` 或 `fetch` 的网络工具，包括 MCP 工具。工具命名不同或需要调整内置代理时，可创建同名用户或项目代理。

## 工作流技能

包内 `subagent-workflows` 技能帮助主代理按上下文拆分工作，例如主代理规划和实施时让子代理探索与独立审查、并行实施与审查、选择续跑或新建会话。技能还说明如何启动内置代理、要求提供可核验的结果，以及用 `peek`、`steer`、`stop` 管理后台任务。Pi 显示技能名称和说明，按需加载，也可手动执行 `/skill:subagent-workflows`。该技能替代官方示例驱动链式模式的提示模板。子代理不会获得此技能。

## 持久化

子会话文件与父会话文件放在一起，`parentSession` 指向父会话。父会话以 `pi-subagent-session` 自定义条目记录每个子会话，因此它们随分支切换，重启后可按需重新打开。父会话使用 `--no-session` 时，子会话只保存在内存。重新打开要求运行环境与创建时一致。切换分支（包括 `/tree`）或关闭父会话时会中止运行中的子代理，执行其扩展的关闭流程后再释放。

## 限制

以下情况受 Pi 当前扩展接口限制。

- 子代理自行创建模型运行环境，可使用 Pi 通过配置和扩展加载的凭据与提供商，无法使用命令行传入的 `--api-key` 或仅在父会话运行环境注册的提供商。
- 结果消息会显示任务用量，但 Pi 的会话总计不包含自定义消息的用量。后续通过 `wait` 返回的运行会计入用量。
- Pi 的扩展能收到输入事件，但收不到消息入队事件。如果其他扩展会异步处理输入，
  建议先加载这些扩展，再加载本插件。否则自动等待期间的插话可能要等到子任务
  下一次调用工具、给出回复或结束时才会送达。Esc 不受加载顺序影响。

## 界面

后台任务显示在编辑器下方的 `pi-subagent` 组件，每个任务占两行，适合窄窗口。第一行显示名称、会话、模型、思考等级、轮数、费用和上下文，第二行显示当前工具调用或文本。底栏的 `pi-subagent` 显示运行数量。pi-todos 使用编辑器上方区域和 `pi-todos*` 键，两者互不冲突。

工具结果和后续消息沿用官方示例的折叠与展开布局。按展开键（默认 Ctrl+O）切换。展开后可查看派发时的任务、代理、模型、思考等级、工作目录、工具与角色，排队和运行中也可查看。旧记录缺失的字段不显示。结果消息与工具结果一样显示为卡片，背景反映运行状态，左键单击可展开或折叠单张卡片，直到下次用展开键统一设置。

## 开发

使用 Node.js 22.19 或更新版本，在包目录执行以下命令。

```sh
npm run check
```

`npm run check` 执行 Biome、TypeScript（含测试）和 Vitest。仅运行测试可用 `npm test`。单元测试模拟 `createAgentSession` 和 `AgentSession`。集成测试使用真实 Pi SDK 和本地 MCP 服务器，无需模型，会话文件写入临时目录。两者均无需提供商凭据，覆盖会话生命周期、排队、结果送达、用量统计、MCP 转发和终端渲染。

建议在 Linux 和 Windows 上使用 Node 22、24 测试。系统禁止创建符号链接时（如未开启开发者模式的 Windows）相关测试会跳过。

仓库开发环境固定使用 Pi 1.10.0，对等依赖要求 Pi 1.5.2 或更新版本。早期检查和真实模型冒烟测试覆盖了 Pi 1.5.2。每次升级 Pi 时请核对以下依赖内部实现的部分。

- `src/mcp.ts` 持有父工具转发、范围投影和来源检查。它沿用 Pi 的 MCP 资源工具名单，
  通过 Pi 为命名内联扩展分配的 `<inline:name>` 路径区分父工具与子扩展注册的同类工具。
