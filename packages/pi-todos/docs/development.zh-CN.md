# 开发

[English](development.md) · 简体中文

## 检查

使用 Node.js 22.19+ 和 npm 11+，在仓库根目录运行以下命令。

```sh
npm ci
npm run check -w packages/pi-todos
npm pack -w packages/pi-todos --dry-run --ignore-scripts --json
git diff --check
```

[CI 工作流](https://github.com/Criogaid/pi-extensions/blob/main/.github/workflows/ci.yml) 会检查受影响的包，其中本包在 Node 22.19 和 24 上接受检查。
工作区检查会运行 Biome、TypeScript 和 Vitest。运行 `npm run format -w packages/pi-todos` 可应用修复。

测试不会通过网络请求模型。`test/setup.ts` 会隔离 HOME 和 USERPROFILE，移除继承的 Pi/XDG 配置路径，并清理临时主目录。
使用真实会话的测试有独立的临时会话目录。切勿让测试夹具指向个人配置或已有会话。

根包锁定了开发用的 Pi SDK 版本。持久化集成测试覆盖 SDK 的参数准备、执行流程、嵌套调用记录器、会话文件、分支切换和上下文压缩。
测试还会借助 Pi 的本地模拟提供方运行真实的 AgentSession 请求和 codemode QuickJS 沙箱，断言写入和恢复前后请求前缀保持不变。
要用另一个已安装的宿主运行测试，请将 `PI_TODOS_TEST_HOST_ROOT` 设为该宿主的包目录（即包含 package.json 的目录。如果包管理器使用符号链接，请填写真实路径，因为测试要据此解析宿主的同级包），然后运行以下命令。

```sh
npm test -w packages/pi-todos -- src/persistence.integration.test.ts
```

测试会解析该包的 SessionManager、外层封装、嵌套调用执行器和智能体执行流程。
工具实现所导入的模块和界面测试夹具仍使用当前检出目录的依赖。这项测试探查所选执行流程和 codemode 沙箱，无法据此确认交互界面或线上提供方的表现。详见[验证记录](validation.zh-CN.md)。

## 本地安装

运行 `pi install ./packages/pi-todos` 安装当前检出的版本，然后启动新会话。
禁用其他注册了 TaskRead 或 TaskWrite 的扩展。只使用新版[配置](configuration.zh-CN.md)。
扩展明确拒绝旧版任务快照，测试和安装都不会转换已有会话。

有关 npm 上的可用情况，请参阅[安装说明](../README.zh-CN.md)。`npm pack --dry-run` 只检查打包结果，不会发布任何内容。

## 职责划分与不变条件

| 模块 | 职责 |
| --- | --- |
| `src/pi/schema.ts` | 输入和结果模式、派生类型、限制、原始输入校验及任务错误。 |
| `src/pi/model.ts` | 在不修改原状态的前提下计算批量操作结果，校验依赖图，定义状态和依赖语义，提供有输出限制的选择器。 |
| `src/pi/persistence.ts` | 只支持一种快照格式，严格按分支恢复，不转换也不回退。 |
| `src/pi/store.ts` | 按会话保存实时状态和恢复失败状态，选择前台会话。 |
| `src/pi/tools/tasks.ts` | 注册两个工具，提交时先持久化再公开新状态，适配结果。 |
| `src/pi/commands/tasks.ts` | 处理 `/tasks` 的任务汇总和详情。 |
| `src/pi/context.ts`、`src/pi/hooks/task-context.ts` | 从首次可见的直接或嵌套任务写入之前的状态中提取有大小限制的任务视图，不保存持久状态。 |
| `src/pi/hooks/task-panel.ts` | 在会话事件中按分支恢复任务，管理面板生命周期和折叠快捷键，清理界面资源。 |
| `src/index.ts` | 读取配置并组装各项注册。 |
| `src/pi/config.ts` | 定义唯一的严格配置模式，解析默认值。 |
| `src/pi/render/format.ts`、`src/pi/render/overlay.ts` | 在终端呈现任务信息。 |
| `src/pi/host.ts`、`src/pi/render/overlay-loader.ts` | 处理宿主生命周期和模块加载边界上的错误。 |

只有已提交的 TaskWrite 或分支恢复才能替换实时任务状态。
计算批量操作结果、追加快照、公开新状态之间没有 await，因此嵌套写入无法穿插执行。Pi 负责确保 JSONL 写入持久保存。
出现 `STORAGE_ERROR` 时，`active` 和后续读取都只反映未变的内存状态。重试创建前请重新加载会话，核对实际落盘的任务。系统没有保证操作恰好执行一次的协议。

原始工具参数在 Pi 强制转换类型前接受校验，随后由宿主向执行函数提供类型明确的输入。
快照解码时会校验新格式和依赖图。下游选择器信任这些边界上的校验。元数据只承载 JSON 数据，不承载私有的可见性规则或执行规则。

修改接口约定时，同步更新模式、使用方、测试、README 和相关参考文档。在同一次改动中删除被替代的处理路径。
引入新版快照不代表支持读取旧版本。

## 行为评估

单元测试和集成测试验证任务语义、隔离和恢复。
两次请求组成的恢复测试中间包含一次成功的非任务工具调用及返回，下一次请求的上下文中必须仍有任务要求和进度。

评估线上提供方时，应固定模型，重复执行工作流程，记录实际请求、令牌用量和缓存读取量，并区分只处理任务记录的请求和执行实质工作的请求。
仅凭消息数或工具调用数无法推算账单。不能根据本地测试宣称成本降低或模型更遵从指令。只要还有活跃任务，即使视图有大小限制，也会持续增加输入量。
