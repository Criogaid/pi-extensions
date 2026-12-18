# 会话生命周期与工具

[English](runtime.md) · 简体中文

[派发任务](../README.zh-CN.md)时，整批任务通过校验、进入队列后就会立即返回批次 `dispatchId` 和会话 ID。主代理可以继续工作。分多次派发的任务共用四个并发名额。

## 查看进度和补充指令

例如，把下面的参数传给 `subagent_control`，查看某个会话最近的三条活动。

```json
{ "action": "peek", "sessions": ["4d6d45bf"], "limit": 3 }
```

`peek` 立即返回，不会领取结果或停止任务。它会显示 `dispatchId`、状态、运行时长、轮数、上下文、任务和按时间从早到晚排列的近期活动（CodeMode 中为 `{ type: "text", text }` 与 `{ type: "tool", name, status, durationMs?, argsPreview?, output? }`，裁剪了更早记录时附 `omittedActivity`）。连续 15 秒没有会话事件时，还会报告静默时长（`quietMs`）。这时可能只是某个工具还没执行完。每次工具调用会显示状态（`not_started`、`running`、`done` 或 `failed`）、已有的耗时信息和输出末尾（运行中保留最多 2,000 个字符，结束后保留末尾 300 个字符）。

工具进度只在本次运行期间保留。已结束的会话只返回运行身份和状态。恢复会话后，没有实时活动的会话显示为 `idle`；如果历史只存在于内存，`peek` 会附带诊断提示新建会话。显式传入的 `sessions` 按首次出现去重并保留请求顺序，未知 ID 在对应位置报告 `UNKNOWN_SESSION`。

`steer` 在发送前检查所有会话 ID。发现未知 ID 时返回 `UNKNOWN_SESSION`，整批不发送。预检通过后，Pi 对目标去重，并行发送，等所有目标都有结果后返回。`steered` 列出已接受指令的会话，`skipped` 列出空闲、已结束或正在停止的会话，`failures` 列出 SDK 拒绝的发送，例如无法排队的扩展命令。重试时只选受影响的会话。如果没有会话接受指令，有发送失败时返回 `STEER_FAILED`，全部跳过时返回 `NO_RUNNING_SUBAGENTS`。Pi 在当前工具调用结束后、下一次模型请求前传递指令。排队任务会在原始任务之后收到指令。要给已完成的任务补充指令，请用 `subagent` 和会话 ID 继续。

即使指令已被接收，任务也可能在读到它之前结束。任务完成、停止或关闭时，会先等正在执行的输入钩子结束，再丢弃未读指令、清空队列，之后才能复用会话。

## 领取结果

主代理正常结束回复时，Pi 会等待当前分支上所有未完成任务，包括分多次派发的任务。一条 `pi-subagent-result` 消息把所有未领取的结果交给主代理一次处理，并在每项标题中标出 `session` 和 `dispatchId`（缺少 `dispatchId` 的历史记录不补造）。工具结果和后续消息卡片沿用 Pi 官方示例的折叠与展开布局。

- 每次运行由 `(dispatchId, session)` 标识，控制工具仍按会话选择目标。如果会话 `A` 的第一批 `d1` 在主代理忙碌时完成且尚未领取，第二批 `d2` 又继续会话 `A`，未指定会话的 `wait` 配合 `until: "any"` 会同时返回 `(d1, A)`（`done`）和 `(d2, A)`（`running`）。重放和自动送达沿用原批次 `dispatchId`。
- 直调 `wait` 和 `stop` 使用单个文本块：先列出所有目标的状态、提前结束原因和目标诊断（将名称和错误摘要压成单行），再用 `[output <session> <dispatchId>]` 标出各份正文（`failed` 或 `aborted` 有中间输出时标为 `— partial, not final`）。若正文某行与 `[output ...]` 标题重名，当次所有标题会加上未在正文中出现的最小 `#N` 数字后缀，原始正文保持不变。
- 在 CodeMode 中，`wait` 和 `stop` 返回 `{ reason?, runs }`（`"complete"` 时省略 `reason`）。仅 `done` 附带 `output`；`failed` 返回 `error` 和 `message`，`failed` 或 `aborted` 有中间输出时才附 `partialOutput`（达到 50 KiB UTF-8 字符上限时标记 `truncated: true` 并返回 `fullOutputPath`）。未知 ID 与无运行记录的空闲会话在对应位置返回 `UNKNOWN_SESSION` 和 `NO_RUN`（多项显式目标全部失败时顶层返回 `BATCH_FAILED`）。
- `wait` 传入 `until: "any"` 后，任一目标完成或已有未领取的结果就会返回。只要还有目标未完成或未送达，已经送达的结果就不会触发返回，也不会再次列出。
- `until: "all"` 等待全部目标完成。`timeout` 只限制这次显式等待。到期后返回已完成的结果和其余任务的实时状态，其余任务继续运行，完成后仍会自动送达。
- Esc 结束父会话的等待。在主代理下次启动前，已有和后来完成的结果只记入对话。Pi 会向扩展发送输入事件，但没有消息入队事件。先加载异步处理输入的扩展，可以让等待中的父会话及时收到插话。

## 恢复会话

Pi 的 `SessionManager` 把子会话文件放在父会话文件旁边，`parentSession` 指向父会话。父会话用 `pi-subagent-session` 自定义条目记录每个子会话，各分支因此能按需重新打开自己的子会话。使用 `--no-session` 时，所有会话只保留在内存中。切换分支（包括通过 `/tree` 切换）或关闭父会话时，Pi 会中止运行中的子代理，执行它们的扩展关闭流程后再释放。

与 Claude Code 和 Codex 一样，子代理的工具范围在创建时固定。首次运行会记录父会话加载的内置工具和项目信任状态的摘要。如果运行环境变化，例如父会话停用了 `codemode`，续跑请求会在整批任务启动前被拒绝。要使用改动后的设置，请新建会话。

## 选择工具和转发 MCP 调用

工具名和 `*` 模式的匹配规则同 Pi 的 `--tools`。不接受以 `+` 或 `-` 开头的修饰符。例如，`["read", "grep", "mcp__github__*"]` 会替换默认工具列表。即使用通配符，也不会授予两个子代理工具。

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

## 开发与实现来源

单元测试模拟 `createAgentSession` 和 `AgentSession`。集成测试使用真实 Pi SDK、本地 MCP 服务器和临时会话文件，无需模型。测试覆盖会话生命周期、排队、结果送达、用量统计、MCP 转发和终端渲染。

仓库开发环境固定使用 Pi 1.10.0。早期检查和真实模型冒烟测试覆盖了最低对等依赖版本 Pi 1.5.2。建议在 Linux 和 Windows 上使用 Node 22（22.19 及以上）和 24 测试。系统禁止创建符号链接时，例如 Windows 未开启开发者模式，相关测试会跳过。

每次升级 Pi 时请核对 [MCP 转发逻辑](../src/pi/mcp.ts)。工具选择和来源检查依赖 Pi 的资源工具名单，以及 Pi 为命名内联扩展分配的 `<inline:name>` 路径，后者用来区分父会话工具与子扩展注册的工具。

本包的渲染、用量统计和并发池源自 Pi 官方的 `examples/extensions/subagent`，会话运行机制源自 [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)。扩展移除了提示模板、链式模式和 `pi` 子进程执行器，重新引入 Markdown 文件作为[代理定义](agents.zh-CN.md)，不保留旧接口兼容层。
