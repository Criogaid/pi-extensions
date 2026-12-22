<div align="center">
  <h1>pi-todos</h1>
  <p>
    <strong>在 <a href="https://github.com/earendil-works/pi">Pi</a> 里跟踪跨多轮对话的任务。</strong><br />
    你和模型共用一份计划，随时能查到上次做到哪一步，还有哪些任务在等前置条件。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 许可证" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **实时进度** — 在编辑器上方查看计划，用 `/tasks` 查看单项任务的详情。
- **批量更新** — 一次建好有依赖关系的任务，或在完成一项任务的同时启动下一项。任一操作失败，整份计划保持原样。
- **分支记录** — 重载、压缩上下文或切换分支后，恢复所选分支的计划，包括通过 codemode 写入的变更。
- **任务摘要** — 模型先看到未完成任务的简要信息，需要时再读取完整记录。

## 安装

本包尚未发布到 npm。运行环境要求为 Pi 1.5.1+ 和 Node.js 22.19+，Pi 版本过低时扩展会在加载时报错并停止。用 Node.js 24 和 npm 11 从源码安装。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-todos
```

安装后启动新的 Pi 会话。Pi 提供宿主依赖。请使用 npm 11 或更高版本，避免同时加载其他注册了 `TaskWrite` 或 `TaskRead` 的扩展。

## 快速开始

在新会话里请 Pi 制订修复计划。

> 用 TaskWrite 记录两个步骤。先复现 CSV 文件最后一行丢失的问题，等有了失败的测试再修复解析器。动手改文件前先给我看计划。

编辑器上方的面板会显示第一项正在进行，第二项还在等第一项完成。输入 `/tasks 2`，就能看到第二项的要求和未完成的前置任务 ID。

## 使用方法

### 查看还有哪些事没做

输入 `/tasks` 查看按状态分组的全部任务。在命令后加 ID 可以查看单条记录，例如 `/tasks 2` 或 `/tasks #2`。全部完成或跳过后面板会隐藏，你仍可查看计划，也可以让 Pi 重新打开某项任务。开始新一轮对话不会清空计划。

按 `ctrl+shift+t` 收起或展开面板，全屏模式下也可以直接单击面板。列表太长时，面板会跟随当前任务滚动。全屏模式下可以用鼠标滚轮浏览，也可以用键盘展开 Pi 的工具输出查看完整列表。详见[面板与 /tasks](docs/overlay.zh-CN.md)。

### 记录进展，接着做下一项

> 测试已经复现了丢行问题。把失败用例记在第一项的进度里，标记完成，再开始修解析器。保留“能处理文件末尾没有换行符的情况”这条要求。

把验收条件写在 `description`，用 `progress` 记录最新进展。前置任务完成后，对应的阻塞就会解除。重新打开前置任务会恢复阻塞，依赖它的任务仍保留原来的状态。依赖关系用于提示先后顺序，允许多项任务同时进行。

Pi 决定不做计划中的某一步时，会把任务标记为 `skipped`，并在 `skipReason` 里写明原因。Pi 会显示通知告诉你原因，依赖它的任务也不再受阻塞。你可以让 Pi 重新打开它。只是推迟的任务仍保持 `pending`。

### 压缩上下文后继续工作

> 看一下未完成的任务。上次修解析器进展到哪了？还有哪个测试需要通过？

即使原来的工具调用已经移出可见对话，Pi 仍能找回之前的工作。直接调用 `TaskWrite` 就能拿到摘要。在 codemode 或其他工具中调用时，要返回或打印写入结果，模型才能在对话中看到摘要。漏掉了也可以用 `TaskRead` 补查。

## 工具参考

两个工具直调时返回紧凑 JSON，CodeMode 脚本拿到对应的对象。脚本用 `"error" in result` 判断失败，从 `result.error` 读取错误码。成功结果和 `active` 摘要都省略 `ok`。发生 `STORAGE_ERROR` 后，摘要和后续读取只能反映内存状态。重试创建前，请重新加载会话，核对已保存的任务。

### `TaskWrite`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `operations` | object[] | 是 | 一批 1–50 个操作，按顺序执行，全部成功才生效。 |
| `operations[].action` | string | 是 | `create`、`update` 或 `delete`。 |
| `ref` | string | 否 | 创建时给新任务起一个批内唯一的名字，供后续操作引用。 |
| `task` | object | 创建时 | 必须提供 `subject` 和 `description`。默认状态为 `pending`，没有前置任务。 |
| `id` | string | 更新或删除时 | 批次开始前已存在的十进制 ID 字符串，如 `"1"`，或同批先前定义的 `ref`。 |
| `set` | object | 更新时 | 只替换传入的任务字段，省略的字段保持原值。 |

表中最后四个参数都写在单个操作里。任务还可设置 `progress`、`owner`、`activeForm` 和 `metadata`。用 `null` 清除这些可选字段。数组和元数据整体替换，`dependsOn: []` 清空依赖。元数据不能隐藏任务。把 `status` 设为 `skipped` 时，必须在同一操作里提供 `skipReason`。

一次创建两项任务。

```json
{
  "operations": [
    { "action": "create", "task": { "subject": "Reproduce the failure", "description": "Find a failing input and retain it as a regression check", "status": "in_progress" } },
    { "action": "create", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior and pass the regression check" } }
  ]
}
```

假设返回的 ID 是 `"1"` 和 `"2"`，可以在一次调用里完成第一项，同时启动第二项。

```json
{
  "operations": [
    { "action": "update", "id": "1", "set": { "status": "completed", "progress": "Regression reproduced" } },
    { "action": "update", "id": "2", "set": { "status": "in_progress", "dependsOn": ["1"] } }
  ]
}
```

还不知道任务 ID 时，可以在创建第一项时指定 `ref`。同一次调用中，后续的 `dependsOn`、`update` 和 `delete` 都能引用这个名字。

```json
{
  "operations": [
    { "action": "create", "ref": "fix", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior" } },
    { "action": "create", "task": { "subject": "Release", "description": "Tag after the fix lands", "dependsOn": ["fix"] } }
  ]
}
```

每个操作的结果都包含任务 ID，指定了 `ref` 时也会原样返回。`delete` 会删除任务及其他任务对它的引用，`released` 列出原先依赖它的任务。同一批删除操作涉及同一个依赖方时，只在首次删除时列出它。找不到指定 ID 或最终依赖关系无效时，整批操作都不生效。如果其他扩展在 `tool_call` 钩子里把参数改成了无效值，两个任务工具都会拒绝执行。

写入成功后，`changed` 表示最终状态是否有变化，`outcomes` 按输入顺序列出操作结果，`active` 给出有长度限制的未完成任务摘要。若有合适的任务，`nextReady` 会推荐第一项无人认领、没有阻塞的待办任务。

### `TaskRead`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `view` | string | 否 | `summary`（默认）或 `details`。 |
| `scope` | string | 否 | 仅限摘要。`active`（默认）只看未完成任务，`all` 包含已完成和已跳过的任务。 |
| `afterId` | string | 否 | 仅限摘要。保持原有范围，从这个 ID 之后继续读取。 |
| `ids` | string[] | 读取详情时 | 按希望返回的顺序给出 1–5 个不同的 ID。此时不能传 `scope` 或 `afterId`。 |

`TaskRead({})` 按 ID 数值顺序返回最多 20 条未完成任务。用 `{"scope":"all"}` 查看整份计划，下一页把 `nextAfterId` 的值传给 `afterId`。摘要还会给出总数 `total` 和剩余条数 `omitted`。

`{"view":"details","ids":["1","2"]}` 返回完整记录，`blockedBy` 列出当前阻塞它们的任务 ID。一次放不下所有记录时，把 `nextIds` 作为下一次的 `ids`。只要有一个 ID 不存在，整个请求就会被拒绝。输出限制、错误和更多示例见[任务工具](docs/tool-schema.zh-CN.md)。

## 配置

配置可选，只支持用户级设置。设置了 `PI_CODING_AGENT_DIR` 时，用它替换路径中的 `~/.pi/agent`。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/extensions/pi-todos/config.json` |

配置项直接写在 JSON 根对象中。下面的示例把面板限制在八行，并更换折叠快捷键。

```json
{
  "taskContext": true,
  "maxWidgetLines": 8,
  "collapseKey": "alt+t"
}
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `taskContext` | boolean | `true` | 向模型请求附加先前未完成任务的摘要。关闭后，任务存储和工具返回值保持不变。 |
| `maxWidgetLines` | integer | `12` | 至少 3 行。计入标题和溢出提示行，末尾空行另算。 |
| `collapseKey` | string | `"ctrl+shift+t"` | 使用小写的 Pi 快捷键写法，设为 `"off"` 可禁用。 |
| `guidance` | object | `{}` | 覆盖 `TaskWrite` 或 `TaskRead` 内置的 `description`、`promptSnippet` 或 `promptGuidelines`。 |

修改后运行 `/reload`。省略的字段使用默认值。JSON 格式错误、未知键或非法值会阻止加载。快捷键语法和自定义工具指引见[配置说明](docs/configuration.zh-CN.md)。

升级时会自动迁移 `~/.config/pi-todos/config.json`。如果 `XDG_CONFIG_HOME` 展开后是绝对路径，则从 `$XDG_CONFIG_HOME/pi-todos/config.json` 迁移。已有的有效新配置优先，验证通过后才会清理旧文件。迁移保留原有会话文件，不转换旧任务数据。旧版任务工具、参数别名、快照和已删除的配置项均不再支持。

## 工作原理

每次变更先在当前分支保存一份快照，再更新实时计划。读取和最终状态没有变化的批次都不保存快照。子会话和无界面会话各自维护任务。即使 SDK 宿主还没调用 `bindExtensions()`，首次调用任务工具也会恢复当前分支的计划。只有前台终端会话能控制面板。

启用 `taskContext` 后，Pi 找到当前对话中仍能看到结果的第一笔写入，取这笔写入之前的最后一份快照。即使外层工具的诊断列表不完整，Pi 也能通过嵌套调用 ID 识别所属工具。任务概况放在最后一次压缩摘要之后，没有摘要时放在开头。追加消息时，这段可复用的前缀保持不变。

概况先列出进行中任务的要求和进展，再列出待办任务摘要。字段缩短或任务省略时会有提示。扩展不会定时提醒，也不会保存提醒消息。设计考虑见[任务工作流方案](docs/task-workflow-plan.zh-CN.md)。

## 使用限制

- 面板和 `/tasks` 需要交互式终端。无界面会话仍可使用任务工具。扩展没有针对旧宿主的兼容逻辑。
- 通过代码构造数组时，每个索引都必须有可枚举的元素，不能有额外的可枚举字符串键。无效输入会在保存前被拒绝。输入和输出限制由 [`LIMITS`](src/pi/schema.ts) 统一定义。

## 开发

在仓库根目录运行以下命令。

```sh
npm run check -w packages/pi-todos
npm test -w packages/pi-todos
npm pack -w packages/pi-todos --dry-run --ignore-scripts --json
git diff --check
```

仓库开发环境固定使用 Pi 1.10.0。[开发说明](docs/development.zh-CN.md) 介绍模块职责、隔离测试环境，以及如何验证其他已安装宿主的执行流程和 codemode 沙箱。修改 `LIMITS` 时请同步更新[任务工具](docs/tool-schema.zh-CN.md)。已有结果见[验证记录](docs/validation.zh-CN.md)。模型是否遵循指引、实际计费多少，需要另行连接提供商评估。

## 许可证

[MIT](LICENSE)
