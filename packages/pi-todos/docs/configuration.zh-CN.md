# 配置

[English](configuration.md) · 简体中文

配置文件 `~/.pi/agent/extensions/pi-todos/config.json` 可选。
要更换 Pi 智能体目录，请设置 `PI_CODING_AGENT_DIR`。扩展加载时会迁移旧版 `pi-todos/config.json`。
如果 `$XDG_CONFIG_HOME` 是绝对路径（包括展开 `~/` 前缀后得到的绝对路径），就从该目录迁移，否则从 `~/.config` 迁移。
只要新文件已存在且有效，即使新旧配置不同，也以新文件为准。新文件通过验证后才会删除旧文件。

文件不存在或字段缺失时使用相应的默认值。JSON 格式错误、未知键、类型错误或值无效都会导致加载失败，错误信息会指出相关字段或文件。
编辑后运行 `/reload`。不再支持 `resumeContext`、`taskReminder` 和旧版四个工具的指导条目。

## 配置项

默认值定义在 [`config.ts`](../src/pi/config.ts) 中。修改时请同步更新下表和该文件中的配置模式。

| 字段 | 规则 | 默认值 |
| --- | --- | --- |
| `taskContext` | 布尔值。在上下文中加入一份固定的未完成任务视图，反映首次可见的任务写入调用之前的状态。可见的外层工具内部发生的写入也算在内。历史记录被压缩或改写时重建基准。 | `true` |
| `maxWidgetLines` | 至少为 3 的整数。限制面板内容行数，含标题和溢出提示行，留白行另计。 | `12` |
| `collapseKey` | 使用小写的 Pi 按键表达式，或用 `"off"` 禁用快捷键。 | `"ctrl+shift+t"` |
| `guidance` | 可选，只能以 `TaskRead` 和 `TaskWrite` 为键覆盖指导内容。 | 内置指导 |

```json
{
  "taskContext": true,
  "maxWidgetLines": 8,
  "collapseKey": "alt+o",
  "guidance": {
    "TaskWrite": {
      "promptGuidelines": [
        "Keep requirements and progress current; complete work only after verification.",
        "Give a create a ref to depend on it from later operations in the same batch."
      ]
    }
  }
}
```

## 折叠快捷键

用 `+` 连接互不重复的修饰键（`ctrl`、`shift`、`alt`、`super`），最后接一个受支持的可打印字符键或命名键。
支持的命名键有 `escape` 和 `esc`（这两个键不能带修饰键）、`enter`、`return`、`tab`、`space`、`backspace`、`delete`、`insert`、`clear`、`home`、`end`、`pageup`、`pagedown`、`up`、`down`、`left`、`right` 以及 `f1` 至 `f12`。

例如 `ctrl+]`、`alt+o`、`super+alt+f5`。系统不会去除首尾空白或转换大小写。像 `ctr+]` 这样的拼写错误会在校验时被拒绝，以免拦截其他按键。

## 工具指导

每个工具条目可设置 `description`、`promptSnippet` 和 `promptGuidelines`。
字符串不能为空。指导条目是非空字符串组成的数组，明确传入空数组可移除该工具的内置指导列表。
提供的每个字段都会替换对应的内置字段。未知工具名和字段会被拒绝。指导内容只改变措辞，工具模式和执行规则保持不变。

覆盖 `TaskWrite` 的 `promptGuidelines` 会移除提示模型使用批内 `ref` 的内置条目，覆盖 `description` 也会移除内置描述中对它的说明。模式仍接受这些引用。
2026-11-12 的抽查中，只移除指导条目时（内置描述和模式仍提及引用），`openai/gpt-6.1-sol` 在 3 次运行中都使用了引用，与默认指导下的结果相同。
这次抽查未覆盖其他模型或描述被覆盖的情况。如果你需要一次调用就写入含依赖关系的计划，请在自定义指导中保留同等含义的提示。

覆盖 `TaskWrite` 的 `promptGuidelines` 还会移除按 ID 顺序处理任务和明确标记跳过的条目。其他地方不会提出这些要求，请在自定义指导中保留同等含义的内容。
使用自定义系统提示替换默认提示时，Pi 也不会附带任何工具的指导条目。内置 `description` 仍会说明设为 `skipped` 时必须提供 `skipReason`。

## 任务上下文

`context` 钩子先找出首次写入，其直接工具结果或外层工具结果仍然可见，再根据这次写入前所选分支上的最后一份快照生成视图。
嵌套写入归属于可见的外层工具，即使诊断调用列表被截断，或脚本在写入后失败，也按此处理。
追加调用不会刷新这份历史基准。压缩使外层调用不再可见后，该调用的最新任务快照就可能成为新基准。

进行中的任务排在前面，附带要求和进度，随后是待处理任务摘要。视图排除元数据以及已完成和已跳过的任务。
引用的文本会明确标为任务数据，用户当前的指令优先。
Codemode 只把脚本输出发给模型。要保留 TaskWrite 返回的摘要，请返回或打印其结果。如果之前省略了这些信息，可用 TaskRead 读取。

限制定义在 [`LIMITS`](../src/pi/schema.ts) 中，详见[工具限制](tool-schema.zh-CN.md#限制)。
`truncatedFields` 标明哪些要求或进度被缩短，末尾会列出省略的任务数量并提示模型使用 TaskRead。
模型的回复不会被视为已确认并据此撤掉视图。视图只在组装上下文时临时生成，所选历史快照中没有未完成任务时就不注入。
这项策略会持续占用输入额度。禁用它不会改变任务存储或工具结果。
