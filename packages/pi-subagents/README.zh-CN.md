<div align="center">
  <h1>pi-subagents</h1>
  <p>
    <strong>在 <a href="https://github.com/earendil-works/pi">Pi</a> 里把独立任务交给子代理，自己继续手头的工作。</strong><br />
    在编辑器下方查看进度，随时补充指令，重启后也能接着上次的对话继续。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 许可证" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **并行处理** — 每次最多派发八项任务，同时运行四项，其余排队等待。
- **复用会话** — 为每个子代理指定模型、工具、角色和工作目录。后续任务需要相同上下文时，用会话 ID 继续。
- **随时调整** — 查看最近的操作，给运行中的子代理补充指令，或先取回最早完成的结果。
- **自动汇总** — Pi 收齐当前分支上多次派发后尚未领取的结果，让主代理一次处理。

## 安装

本包尚未发布到 npm。运行环境要求为 Pi 1.5.2+ 和 Node.js 22.19+，Pi 版本过低时扩展会在加载时报错并停止。用 Node.js 24 和 npm 11 从源码安装。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-subagents
```

安装后启动新的 Pi 会话。无需配置文件，内置代理就能使用你当前的模型。

## 快速开始

如果工作区里有尚未提交的登录逻辑改动，可以让 Pi 分头检查。

> 并行启动两个子代理。让 scout 从 HTTP 处理函数一路追到会话创建，让 reviewer 检查当前改动有没有漏掉过期检查。汇总两边的发现，附上文件名和行号。

编辑器下方会出现两项任务，底栏显示运行数量。两项都完成后，Pi 会一起展示结果，主代理就能对照两边的证据。

## 使用方法

### 拆分调查任务

新子代理只能看到分给它的任务，看不到父会话的对话。把涉及的文件、限制条件和需要的证据写清楚。并行改代码时，让每个代理负责不同的文件。

| 内置代理 | 适用任务 |
| --- | --- |
| `scout` | 只读梳理一条代码路径。 |
| `reviewer` | 找出本次改动引入的缺陷，按 `file:line` 标出位置。 |
| `researcher` | 查阅一手资料，为每条结论注明来源。 |
| `worker` | 在指定文件内完成改动。 |
| `test-writer` | 编写测试，发现源码缺陷时报告给主代理，保留生产代码原样。 |

用 `/skill:subagent-workflows` 加载工作流技能，帮助主代理拆分任务、核查报告、判断何时复用会话。工具清单、报告格式和可自定义的 Markdown 示例见[代理定义](docs/agents.zh-CN.md)。

### 查看停了很久的任务，补充检查范围

> 看看 reviewer 在做什么。如果还没结束，让它也检查一下已过期的令牌。scout 继续原来的工作。

编辑器下方每项任务占两行。第一行显示名称、会话 ID、模型、思考等级、轮数、费用和上下文，第二行显示当前工具调用或文本。组件和底栏使用 `pi-subagent` 键。[pi-todos](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-todos/README.zh-CN.md) 使用编辑器上方的区域和 `pi-todos*` 键，两者可以同时使用。

按 Ctrl+O（Pi 默认展开键）可以查看派发时的任务、代理、模型、思考等级、目录、工具和角色，排队时也能查看。旧记录只显示当时保存的字段。结果卡片用背景颜色区分状态。左键单击可单独展开或折叠一张卡片，下次按展开键时再统一切换。

### 提前取回结果，稍后继续追问

> 哪一项先查完就先给我看它的发现，其他任务留在后台继续。

通常主代理简短说明进度后就可以结束这次回复，Pi 会自动等待。如果下一步取决于某项结果，可以让主代理提前取回。按 Esc 会中断等待，子代理继续运行。切换分支或关闭父会话会取消任务。

要追问时，可以说“继续 scout 的会话 `4d6d45bf`，列出有风险的调用位置”。把 ID 换成实际显示的值。要改模型、工具或其他设置，请新建会话。

## 工具参考

### `subagent`

```json
{
  "runs": [
    { "agent": "scout", "task": "Trace login from the HTTP handler to session creation. Cite file and line." },
    { "agent": "reviewer", "task": "Review the current login diff for missing expiry checks. Cite file and line." }
  ]
}
```

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `runs` | object[] | 是 | 唯一的顶层参数，每次提交 1–8 项任务。 |
| `runs[].task` | string | 是 | 非空白的任务说明，包含本次需要的上下文。 |
| `runs[].session` | string | 否 | 继续当前分支上的空闲会话。指定后只能再传 `task`。 |
| `runs[].agent` | string | 否 | 按指定名称的 Markdown 代理定义新建会话。 |
| `runs[].name` | string | 否 | 显示名称。默认用代理名，没有代理名时截取任务开头。 |
| `runs[].role` | string | 否 | 在会话系统提示中的代理角色之后追加指令。 |
| `runs[].cwd` | string | 否 | 必须是已有目录。相对路径从父会话工作目录解析，省略时沿用该目录。 |
| `runs[].model` | string | 否 | `provider/id` 或唯一的模型 ID。默认用代理指定的模型，其次用当前模型。 |
| `runs[].thinking` | string | 否 | `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。Pi 选择并记录模型支持的最接近等级。 |
| `runs[].tools` | string[] | 否 | 用工具名或 `*` 模式替换预设列表。预设也没指定时，沿用父会话除 MCP 外的活动工具。`[]` 表示不给任何工具。 |

Pi 先校验整批任务。任务说明为空白、目录无效或重复指定同一会话续跑，都会让整批任务无法启动，并返回带稳定 `error` 错误码与 `message` 的 `isError` 结果（宿主参数校验或预先取消的调用仍按异常拒绝）。校验通过后会为当次派发生成一个不透明的 `dispatchId`，同批启动的任务共用它——继续已有会话时保留原 `session` ID 并使用新批次的 `dispatchId`——同时按输入 `runs` 的顺序立即返回会话 ID（CodeMode 中为 `{ dispatchId, sessions }`）。下面的示例同时新建和继续会话，使用时请换成可用的模型和已有会话 ID。`name` 只设置显示名称，加载预设要用 `agent`。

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

每次运行由 `(dispatchId, session)` 唯一标识。直调 `wait` 和 `stop` 先列出所有目标的状态、提前结束原因和目标诊断，再用 `[output <session> <dispatchId>]` 分隔正文（`failed` 或 `aborted` 有中间文本时标为 `partial, not final`）。在 CodeMode 中，仅 `done` 使用 `output`；`failed` 返回 `error` 和 `message`，`failed` 或 `aborted` 只有在产生中间文本时才附带 `partialOutput`。达到模型输出 token 上限算失败（`OUTPUT_TOKEN_LIMIT`）。单次运行文本超过 50 KiB（51,200 字节）时保留开头部分，按完整 UTF-8 字符边界截断。完整文本保存到临时文件，直调文本写出其路径，CodeMode 在 `truncated: true` 旁返回 `fullOutputPath`；也可以继续该会话询问。

### `subagent_control`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `action` | string | 是 | `list`、`agents`、`peek`、`steer`、`wait` 或 `stop`。 |
| `sessions` | string[] | 否 | 目标会话 ID。省略时使用各操作的默认范围。 |
| `message` | string | `steer` 时 | 发给所选任务的补充指令，不能全是空白。 |
| `limit` | integer | 否 | `peek` 为每项任务显示最近 1–50 条活动，默认 10 条。 |
| `until` | string | 否 | `wait` 等全部目标完成用 `all`（默认），等任一目标完成用 `any`。 |
| `timeout` | integer | 否 | 限制这次显式等待的时长，范围 1–3,600 秒。默认不限时。 |

| 操作 | 默认范围和返回内容 |
| --- | --- |
| `list` | 当前分支所有会话的设置、当前 `status`（`queued`、`running` 或 `idle`）和活动 `dispatchId`（CodeMode 中为 `{ sessions }`）。空闲会话有上次运行记录时附 `last`（`dispatchId`、`status`、`durationMs`、`cost`）。 |
| `agents` | 可选的代理预设和无效文件的诊断信息（`{ agents, diagnostics? }`），不包含角色正文。 |
| `peek` | 活动任务（`{ runs }`）按时间顺序排列的 `activity`（`text` 与 `tool` 项）、耗时、静默时长和输出末尾。已结束会话只返回运行身份与状态。查看后仍可正常领取结果。 |
| `steer` | 给运行中和排队中的任务追加指令。`steered` 列出已接受指令的会话，`skipped` 列出已结束或正在停止的会话，`failures` 列出无法确认送达的会话。发现未知 ID 时整批不发送。 |
| `wait` | 活动任务和未送达的结果（`{ reason?, runs }`）。提前返回（`reason` 为 `any`、`timeout` 或 `interrupted`）时同时包含已完成结果和仍在运行的目标状态。 |
| `stop` | 中止活动任务并返回最终 `{ reason?, runs }` 状态。 |

例如，先给一个会话补充指令，再从所有会话中取回最早可用的结果，最多等 30 秒。

```json
{ "action": "steer", "sessions": ["4d6d45bf"], "message": "Also check expired tokens." }
```

```json
{ "action": "wait", "until": "any", "timeout": 30 }
```

在 codemode 外直接调用 `wait`，省略 `timeout` 即可持续等待，无需轮询。给 `list`、`peek`、`wait` 和 `stop` 显式传入 `sessions` 时按首次出现去重并保留请求顺序，未知或无运行记录的目标在原位置报告 `UNKNOWN_SESSION`（`no such session`）或 `NO_RUN`（`wait` 与 `stop` 上的 `no run`；多项全部失败时顶层为 `BATCH_FAILED`）。子代理运行本身以 `failed` 或 `aborted` 结束属于正常状态观察，不算控制请求失败。`wait` 和 `stop` 已经返回的结果不会重复推送。结果如何送达、同会话多次运行如何区分、等待如何中断以及 MCP 如何转发，见[会话生命周期与工具](docs/runtime.zh-CN.md)。

## 配置

模型配置可选。设置了 `PI_CODING_AGENT_DIR` 时，用它替换路径中的 `~/.pi/agent`。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/extensions/pi-subagents/config.json` |
| 受信任的项目 | `<project>/.pi/extensions/pi-subagents/config.json` |

把 `models` 写在 JSON 根对象中。请按实际可用的模型替换示例 ID 和说明，写明速度、价格、强项和弱项。单价较低的模型如果需要更多轮对话，总费用反而可能更高。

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

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `models` | object | `{}` | 以 `provider/id` 为键的候选模型列表。 |
| `models.<provider/id>.description` | string | 每项必填 | 供主代理选择模型的说明，不能全是空白。 |
| `models.<provider/id>.thinking` | string | 当前等级 | 任务或代理选定该模型，但二者都没指定等级时使用。任务指定的等级优先于代理预设。 |

Pi 每轮重新读取配置。在受信任项目中，从父会话工作目录向上查找最近的配置。同一模型的项目条目整体替换用户条目，其余用户条目保留。升级时会自动迁移 `~/.pi/agent/subagent.json` 和受信任项目的 `.pi/subagent.json`。同一作用域内已有的有效新配置优先，验证通过后才清理旧文件。

启用 `subagent` 后，系统提示的 `subagent_models` 段会列出配置的模型，标明哪些当前不可用。列表为空时省略该段。配置无效时，Pi 会指出出错字段，并提示主代理通知你。修好前可以沿用当前模型，或在选定模型时一并指定思考等级。需要从无效配置读取默认等级的新任务会失败。

## 工作原理

每个子代理都是 Pi SDK 在当前进程中创建的 `AgentSession`。Pi 把子会话保存在父会话文件旁，重启后可以在同一分支重新打开。使用 `--no-session` 时，父子会话都只保留在内存中。会话设置创建后固定，项目信任状态或父会话加载的内置工具变化后，可能需要新建会话。

正常结束前，Pi 等待排队中和运行中的任务完成，期间无需轮询，也不会调用主模型。所有未领取的结果（包括失败）合成一条 `pi-subagent-result` 消息。交互界面保留之前的进度回复。`pi -p` 会等主代理处理完这条消息再正常退出。

## 使用限制

- 自动等待没有超时。任务卡住时，可以让 Pi 查看或停止它。按 Esc 后，结果仍会写入对话，直到主代理下次启动才会再发请求。
- 子代理不能继续派发子代理。MCP 工具需要显式指定名称或匹配模式，调用时经过父会话权限检查。共享的 codemode 工作线程可能全部被占用，详见[运行机制](docs/runtime.zh-CN.md)。
- 子代理使用 Pi 从配置和扩展加载的凭据与提供商，无法使用命令行传入的 `--api-key` 或只在父会话运行环境注册的提供商。
- 结果消息会显示用量。Pi 的会话总计不含自定义消息的用量，后续通过 `wait` 返回该任务时才会计入。
- 请先加载异步处理输入的扩展。否则自动等待期间的插话可能要等到子任务下一次调用工具、回复或结束时才会送达。Esc 不受加载顺序影响。

## 开发

在仓库根目录运行以下命令。

```sh
npm run check -w packages/pi-subagents
npm test -w packages/pi-subagents
git diff --check
```

第一条命令运行 Biome、TypeScript（含测试）和 Vitest，第二条只运行测试。两者都不需要提供商凭据。测试覆盖范围、升级 Pi 时的核对事项和实现来源见[运行机制](docs/runtime.zh-CN.md)。

## 许可证

[MIT](LICENSE)
