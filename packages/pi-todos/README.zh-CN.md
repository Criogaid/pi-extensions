# @criogaid/pi-todos

[English](README.md) · 简体中文

[Pi](https://github.com/earendil-works/pi) 的会话任务管理扩展。模型把需求、当前进度和依赖关系保存在同一份计划中。你可以从编辑器上方的面板或 `/tasks` 查看它。

`TaskWrite` 按顺序原子执行一批操作，`TaskRead` 返回有长度限制的摘要或指定任务的完整记录。每次变更都先保存一个分支快照，再更新当前状态。读取和最终状态不变的操作不保存快照。重载、上下文压缩和分支切换都会保留任务，包括在 codemode 中写入的任务。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-todos
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-todos
```

安装后启动新会话。Pi 提供运行时依赖。旧版任务工具、参数别名、快照和已删除的配置键均不兼容。配置位置迁移不会转换旧任务数据，也不会改写或删除现有会话文件。请使用[当前配置格式](docs/configuration.md#settings)，也可以省略配置文件。

## 使用计划

当需求或进度容易遗失时，让模型记录任务。首次规划可以一次创建多个任务。

```json
{
  "operations": [
    { "action": "create", "task": { "subject": "Reproduce the failure", "description": "Find a failing input and retain it as a regression check", "status": "in_progress" } },
    { "action": "create", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior and pass the regression check" } }
  ]
}
```

同批次中有依赖关系的任务可在 `create` 时指定 `ref`，供后续操作引用。

```json
{
  "operations": [
    { "action": "create", "ref": "fix", "task": { "subject": "Implement the fix", "description": "Preserve supported behavior" } },
    { "action": "create", "task": { "subject": "Release", "description": "Tag after the fix lands", "dependsOn": ["fix"] } }
  ]
}
```

结果会返回分配的 ID 和各自的 `ref`。可以在同一次 `TaskWrite` 中完成一个任务并启动下一个。

```json
{
  "operations": [
    { "action": "update", "id": "1", "set": { "status": "completed", "progress": "Regression reproduced" } },
    { "action": "update", "id": "2", "set": { "status": "in_progress", "dependsOn": ["1"] } }
  ]
}
```

把需求写在 `description`，用 `progress` 保存最新进度。传入的字段整体替换原值，省略的字段保持不变。`null` 清除可选字段，`dependsOn: []` 移除依赖。`delete` 删除任务及其他任务对它的引用，结果的 `released` 列出原先依赖它的任务。同批多次删除涉及同一个依赖方时，只在首次删除时列出一次。

批次中引用的数字 ID 必须在批次开始前存在。同批新任务要在 `create` 中设置 `ref`（如 `{"action":"create","ref":"a",...}`），再在后续 `dependsOn`、`update` 或 `delete` 中引用。ID 缺失或最终依赖无效会拒绝整批操作。扩展不强制调度，也允许多个任务同时进行。

`TaskRead({})` 显示未完成任务。`{"scope":"all"}` 包含已完成任务，`{"view":"details","ids":["1","2"]}` 返回完整记录。按 `nextAfterId` 或 `nextIds` 继续查看省略的记录。写入结果已包含有长度限制的活动任务摘要，有可开始的任务时还会给出建议。

## 上下文延续与查看

直接调用 TaskWrite 会返回当前活动任务摘要。在 codemode 或其他封装中写入时，返回或打印写入结果即可把摘要留在对话中。如果封装省略了结果，可调用 TaskRead。

开启 `taskContext` 后，请求会附带当前可见对话之前的任务概况，例如压缩前的任务。概况有长度限制，取自第一笔仍能看到直接或外层工具结果的写入之前的最后一份快照。即使诊断调用列表不完整，Pi 也能通过嵌套调用 ID 找到所属封装。概况放在最后一次压缩摘要之后，没有摘要时放在开头。追加消息时位置和内容保持固定，便于复用共同前缀。

进行中的任务包含需求和进度，待处理任务只显示摘要。缩短或省略的内容会有提示。扩展不会定时提醒或保存提醒消息。

已完成任务仍可查看或重新打开。全部完成时面板隐藏，`/tasks` 仍可查看计划。新一轮运行不会清空任务。元数据不能隐藏任务。子会话和无界面会话各自维护状态，不控制前台面板。

按 `ctrl+shift+t` 收起或展开面板。长列表使用滚动窗口，展开 Pi 工具输出可以查看全表。`/tasks` 按状态分组显示全部任务，`/tasks <id>` 显示单条完整记录。详见[显示行为](docs/overlay.md)。

## 配置与限制

用户配置文件为 `~/.pi/agent/extensions/pi-todos/config.json`。设置了 `PI_CODING_AGENT_DIR` 时，用它替换路径中的 `~/.pi/agent`。仅支持用户配置。配置项直接写在 JSON 根对象中。

升级时会自动迁移 `~/.config/pi-todos/config.json`（若 `XDG_CONFIG_HOME` 是绝对路径，则为 `$XDG_CONFIG_HOME/pi-todos/config.json`）。同一范围内已有的有效新配置优先，验证通过后才会自动清理旧配置。

```json
{
  "taskContext": true,
  "maxWidgetLines": 8,
  "collapseKey": "alt+t"
}
```

修改后重载。缺失的字段使用默认值。JSON 格式错误、未知键或非法值会阻止加载。默认值及如何覆盖模型指引见[配置说明](docs/configuration.md#settings)。

输入限制和输出预算统一定义在 [`LIMITS`](src/schema.ts)。[工具参考](docs/tool-schema.md#bounds) 记录具体数值和续读方式。调整约定时需同步更新两处。以代码构造的数组每个索引都要有元素，不能有额外的可枚举字符串键。无效输入会在保存变更前被拒绝。

## 开发与要求

使用 Node.js 22.19+ 和 npm 11+。仓库开发环境固定使用 Pi 1.10.0。可按[开发说明](docs/development.md) 测试其他已安装宿主的执行流程和 codemode 沙箱，历史结果见[验证记录](docs/validation.md)。没有旧宿主兼容分支。面板需要终端界面，无界面会话仍可使用任务功能。避免同时加载注册同名工具的扩展。

在包目录运行以下命令。

```sh
npm run check
npm test
npm pack --dry-run --ignore-scripts --json
git diff --check
```

[开发说明](docs/development.md) 还介绍模块职责、隔离测试环境和其他宿主的测试方法。真实模型是否遵守指引及实际计费用量需要单独连接提供商评估，本地测试无法验证。

## 许可证

[MIT](LICENSE)
