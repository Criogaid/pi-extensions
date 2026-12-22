# 任务工具

[English](tool-schema.md) · 简体中文

`TaskRead` 和 `TaskWrite` 共同操作当前会话独有的一份状态。
工具模式、结果结构和限制定义在 [`schema.ts`](../src/pi/schema.ts) 中，业务状态转换和共用选择器位于 [`model.ts`](../src/pi/model.ts)。

## 任务模型

| 字段 | 含义 |
| --- | --- |
| `id` | 系统分配的十进制正整数字符串。在分支历史中保持稳定，删除任务不会重置编号。 |
| `subject` | 必填，概括预期成果的标题。 |
| `description` | 必填，记录要求、约束和完成标准。 |
| `progress` | 可选，可替换的进度记录，包含发现和下一步行动。 |
| `skipReason` | 不做已跳过任务的原因。只在任务处于跳过状态时存在。 |
| `status` | `pending`、`in_progress`、`completed` 或 `skipped`。创建时默认为待处理。 |
| `dependsOn` | 前置任务的 ID，只保存在依赖这些任务的一方。创建时默认为空数组。 |
| `owner` | 可选，表示任务分配给谁，不提供锁定功能，也不授予子智能体权限。 |
| `activeForm` | 可选，任务进行中显示的标签。 |
| `metadata` | 可选的 JSON 对象。所有键都不影响可见性或调度。 |

所有文本字段必须至少包含一个非空白字符。可选字段可用 `null` 清除，省略的字段保持原值。
数组和元数据整体替换。元数据内部的 `null` 是普通数据。

允许任意状态转换。依赖关系不强制规定开始顺序。
前置任务完成或跳过后，依赖它的任务不再受它阻塞。重新打开前置任务会恢复这项阻塞，但不会重新打开依赖它的任务。
所有视图都根据未完成的前置任务推导 `blockedBy`。任务详情中的 `dependsOn` 始终保留完整依赖关系。

`skipped` 表示决定不做某项计划中的任务。设置该状态的操作必须同时提供 `skipReason`，否则整批操作失败，并针对 `skipReason` 返回 `INVALID_ARGUMENTS`。`progress` 保留最后一次进度记录。
之后可以替换原因，但任务仍为跳过状态时不能清空，其他状态下也不能设置。跳过的任务和已完成任务一样可以重新打开，原因随之移除。只是推迟的任务应保持 `pending`。

默认指导要求模型按 ID 顺序处理可以开始的任务，不做时明确标记跳过，不能直接越过。扩展不强制执行这条规则，返回结果中也不附带相关提醒。

## TaskWrite

```ts
TaskWrite({
  operations: [
    { action: "update", id: "1", set: { status: "completed", progress: "Checks passed" } },
    { action: "update", id: "2", set: { status: "in_progress", dependsOn: ["1"] } },
    { action: "create", task: { subject: "Investigate the new issue", description: "Identify the cause" } }
  ]
})
```

`create` 操作可以携带 `ref`（字母开头，后接字母、数字、`_` 或 `-`，最长 40 个字符，同一请求内唯一）。
同一请求中，后续操作的 `dependsOn` 条目可以用这个引用代替 ID，因此一次调用就能写入含依赖关系的计划。例如先写 `{ action: "create", ref: "a", task: {...} }`，再写 `{ action: "create", task: { ..., dependsOn: ["a", "3"] } }`。
引用指向本次请求中先前创建的任务。引用尚未创建的任务或使用未知引用会导致整批被拒绝。引用不会存入任务。
`update` 和 `delete` 也可以通过引用指定本次请求中先前创建的任务，数字 ID 仍须在请求前就已存在。
`create` 的结果会在分配的 `id` 旁返回原 `ref`。删除会移除其他任务对被删任务的依赖，所以 `delete` 的结果会在 `released` 中列出原先 `dependsOn` 包含被删任务的任务 ID。如果仍需某项依赖，可用 `update` 重新添加。

即使只有一项操作，也使用同样的数组结构。`create.task` 必须提供 subject 和 description，也接受其余可编辑字段。
`update.set` 接受可编辑字段的任意子集，包括不做任何修改的空对象。`delete` 只需指定 `id`，会删除该任务及对它的引用。删除不代表完成。

各操作按顺序作用于尚未公开的候选状态。任何位置引用的数字 ID 都必须在请求前存在。
要关联同一请求内创建的任务，请给 `create` 指定 `ref`，再在后续操作中使用它。删除后再更新同一任务会失败。
最终依赖图中只要存在缺失的 ID、自依赖或环，整批就会被拒绝。如果后续操作能消除环，中间状态允许出现环。

存储方面的取舍是每次保存变更都追加一份完整任务快照。这样恢复和切换分支只需解码一次，无须重放操作。
因此会话文件大小随写入次数与任务数的乘积增长。按典型记录大小估算，10 个任务、每项要求 300 个字符、写入 50 次约占 0.3 MB，20 个任务、每项 800 个字符、写入 100 次约占 2 MB，50 个任务、每项 2,000 个字符、写入 200 次约占 22 MB。
将变更合并为更少的批次写入可减少占用。单个会话的任务总数没有上限。
2026-11-12 实测，每项要求为 300 个字符时，执行并序列化一次只含一项操作的写入，在 1,000 个任务下约需 1 ms（快照 0.38 MB），在 5,000 个任务下不到 6 ms（快照 1.9 MB）。因此主要开销在存储空间。删除不再需要的任务可减小快照。

候选状态有变化时，先保存一次再对外公开。被拒绝的批次不会公开任何变更，也不分配 ID。整批执行前后状态相同时不保存快照。
计算、追加和公开同步执行，步骤之间没有 await，并发嵌套调用也遵循这一规则。

```ts
{
  changed: boolean,
  outcomes: Array<{
    action: "create" | "update" | "delete",
    id: string,
    ref?: string,        // create only: echoes the request's ref
    released?: string[], // delete only: dependents that lost the dependency; omitted when empty
    changed: boolean
  }>,
  active: SummaryPage,
  nextReady?: TaskSummary
}
```

各项结果按输入顺序与操作一一对应。每项的 `changed` 描述该操作的变化，顶层标志描述整批的净变化。
提示只根据最终状态生成。`nextReady` 是首个待处理、没有负责人且当前没有阻塞项的任务。它仅供参考，不会预留任务或限制调度。

## TaskRead

```ts
TaskRead({})
TaskRead({ view: "summary", scope: "all", afterId: "20" })
TaskRead({ view: "details", ids: ["1", "2"] })
```

默认返回摘要。`scope` 默认为 `active`（未完成任务），`all` 还包含已完成和已跳过的任务。
任务按创建时分配的 ID 数值排序。`afterId` 是不包含自身的游标，因此已删除任务的 ID 仍可用作游标。
每页会报告匹配任务总数和本页之后剩余的任务数。如果仍有任务未列出，保持范围不变，用 `nextAfterId` 继续读取。

详情模式必须指定 `ids`，不能指定 `scope` 和 `afterId`。结果按请求顺序返回完整存储的任务及当前的 `blockedBy`。
为遵守输出限制，一次可能只返回所请求任务中靠前的若干项。用 `nextIds` 再发起详情请求即可继续读取。存储字段绝不会被悄悄截短。
只要选中的 ID 有一个未知，请求就会被拒绝，不返回部分详情。

```ts
type TaskSummary = { id: string, subject: string, status: string, owner?: string, blockedBy: string[] };
type SummaryPage = {
  view: "summary", scope: "active" | "all",
  tasks: TaskSummary[], total: number, omitted: number, nextAfterId?: string
};
type DetailPage = { view: "details", tasks: TaskDetail[], nextIds: string[] };
```

## 限制

这些限制用于保障安全并控制模型需要关注的信息量，不能通过配置修改。请同步更新 [`LIMITS`](../src/pi/schema.ts)、本节和关联的 README。
输出预算按序列化 JSON 的 UTF-8 字节计算，存储任务的长度按 JavaScript 字符串长度（UTF-16 码元）计算，文本模式的长度限制和上下文字段的截短按 Unicode 码点计算。

| 输入或视图 | 上限 |
| --- | --- |
| 每次写入的操作数 | 50 |
| 每项任务的前置任务数 | 100 个不同的 ID（请求中也可用批内引用） |
| 批内引用名 | 40 个字符，字母开头，后接字母、数字、`_` 或 `-` |
| 每次读取详情选取的 ID 数 | 5 |
| 标题 | 240 个码点 |
| 要求 | 8,000 个码点 |
| 进度 | 2,000 个码点 |
| 负责人或进行中标签 | 160 个码点 |
| 存储任务序列化为 JSON 后的长度 | 16,000 个 UTF-16 码元 |
| JSON 嵌套深度，含请求或快照的外层结构 | 32 层对象或数组 |
| 摘要页 | 20 条记录且不超过 8,000 个 UTF-8 字节 |
| 详情结果 | 24,000 个 UTF-8 字节，但总会包含第一个选中的任务 |
| 当前任务上下文 | 20 条记录且不超过 6,000 个 UTF-8 字节 |
| 上下文中的要求和进度 | 每个字段最多 800 个码点，必要时进一步截短以适应总长度限制 |

详情响应总会完整包含第一个选中的任务，即使它的多字节文本本身已超过字节预算，因此 `nextIds` 总能前进；其后的任务只在响应不超出预算时加入。较小的摘要和操作数上限也限制了写入反馈的大小。
ID 必须是十进制正整数字符串，不能包含 `#`、空格或前导零，也不接受通过类型强制转换得到的数字。分配到最大安全整数后停止分配。
输入包含未知字段或参数结构不符时，会在宿主强制转换前被拒绝。
通过程序传入的值也必须符合 JSON，显式的 `undefined`、非有限数、负零（持久化后会变成 `0`）、函数和循环引用都会被拒绝。
通过校验的输入会先复制一次，转为普通数据后再读取。检查时抛出异常的值按无效输入处理。
数组的所有索引都必须存在且可枚举，不能有额外的可枚举字符串键。空数组和显式的 `null` 元素均有效。数组结构无效会导致整个输入在执行前被拒绝。

## 错误与结构化输出

两个工具都声明了 `outputSchema`。同一份结果生成 `content` 中单个文本块里的紧凑 JSON、渲染器使用的 `details` 和 CodeMode 从 `structuredContent` 读取的对象。标题中的换行保留在 JSON 字符串里。分页预算按实际序列化长度计算，包含续读字段。

成功结果和嵌套的 `active` 摘要都省略 `ok`。旧脚本请改用 `"error" in result` 判断失败，错误码从 `result.error.code` 移到了 `result.error`。业务错误和存储失败会标记 `isError: true`，CodeMode 脚本仍能拿到下面的对象。

```ts
type Failure = {
  error: "INVALID_ARGUMENTS" | "NOT_FOUND" | "INVALID_GRAPH" | "ABORTED" | "STORAGE_ERROR",
  field: string,
  message: string,
  index?: number,
  id?: string,
  active?: SummaryPage
}
```

`index` 是出错操作的位置，从零开始。状态可用时，结果包含便于恢复的活跃任务摘要，即使没有活跃任务也会明确返回空摘要。
状态不可用时省略 `active`。宿主校验或权限检查可能在执行前让 Promise 被拒绝。这个阶段被拒绝的请求不会写入任何内容。

发生 `STORAGE_ERROR` 后，只能确认内存状态未变。`active` 和同一会话中再次调用 `TaskRead` 的结果都只反映内存状态，快照可能已经写入磁盘。重试创建前请重新加载会话并核对任务。系统没有幂等键或自动重试机制。

## 持久化与生命周期

`pi-todos-tasks` 类型的快照使用第 2 版格式，包含 tasks、highWaterMark 和来源调用的 toolCallId。
只读写这一种格式。所选分支上的每份任务快照都必须受支持且有效。系统不会跳过无效数据去恢复更早的状态。
恢复失败后，任务工具会被阻止使用，直到选择新会话或有效分支。其他扩展的条目不属于任务快照。

终端仍可显示带 `ok` 和嵌套错误的历史结果。已有会话文件原样保留。系统不提供旧版工具、参数修复、快照转换器或降级处理。
不会从工具结果文本或嵌套调用诊断信息中推断任务。

已完成和已跳过的任务仍会保存，可重新打开。每轮运行开始时不会清空任务，也没有隐藏任务策略、提醒定时器或恢复确认机制。
[当前上下文策略](configuration.zh-CN.md#任务上下文)和面板都从同一份状态生成视图。
