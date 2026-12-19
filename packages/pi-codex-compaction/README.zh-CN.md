<div align="center">
  <h1>pi-codex-compaction</h1>
  <p>
    <strong>在 <a href="https://github.com/earendil-works/pi">Pi</a> 中压缩长对话，保留最近的工作记录。</strong><br />
    当前对话模型负责 Codex 远程压缩，也可以另选模型生成文字摘要。
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/v/@criogaid/pi-codex-compaction" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **远程压缩** — 支持 Codex Remote Compaction V2 的模型默认会把较早的对话保存为加密检查点。
- **故障恢复** — 遇到暂时故障时，保留兼容的检查点，只为新移出上下文的消息生成摘要。
- **独立摘要模型** — 单独选择生成文字摘要的模型和思考等级，对话设置保持不变。
- **思考等级更新** — 可让普通对话和 V2 请求都在历史中记录思考等级变化。

## 安装

```sh
pi install npm:@criogaid/pi-codex-compaction
```

npm 版 0.6.0 需要 Pi 1.5.0 或更新版本。要使用 `/persistent` 或让 V2 通过 WebSocket 增量发送输入，请安装当前仓库的源码版。这两项功能尚未包含在 0.6.0 中。

<details>
<summary>从源码安装</summary>

使用 Node.js 24 和 npm 11。扩展本身可在 Node.js 22.19 或更新版本上运行。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-codex-compaction
```

</details>

## 快速开始

用支持 V2 的模型聊上几轮，执行 `/compact`。成功后，Pi 会显示 `Codex Remote Compaction V2 completed for`，后面是服务商和模型 ID。你可以接着最近的消息继续对话。Pi 自动压缩或处理上下文溢出时也会调用扩展。

## 使用方法

### 选择摘要模型

执行 `/codex-compaction`，在 `Summary model` 中搜索模型并选择思考等级。例如，选中 `gpt-6.1-sol` 和 `high` 后，只有生成文字摘要时才用这组设置。V2 仍由对话模型处理。选择 `Use the chat model` 可恢复默认设置。

如果希望每次都生成文字摘要，关闭 `Remote Compaction V2`。在 `/compact` 后附加的要求（如 `/compact 保留尚未完成的任务`）只对文字摘要生效，V2 会忽略这些要求。

### 开启持续推理（仅源码版）

使用 `openai-responses` 的 `gpt-6.3-astra` 时，执行 `/persistent`。页脚会显示 `Persistent`，取得截止时间后会显示倒计时。再次执行可恢复 Pi 当前的思考等级。切换模型或重载 Pi 会关闭持续推理。长时间运行可能增加费用。

使用 Codex 协议时，只有模型能调用本地时钟工具。Pi 的执行事件还会提供 `clock.curr_time` 的 UTC 时间，以及 `clock.sleep` 的实际耗时（毫秒）和中断状态。CodeMode 脚本无法调用这两个工具。

[协议指南](docs/protocols.zh-CN.md)介绍了持续推理的时钟和时间预算，以及如何为其他模型或网关指定协议。

## 配置

菜单和压缩完成提示会去掉终端控制符，将模型名称显示在一行内。请求和保存的设置仍使用原始模型 ID。如果两个模型的显示名称完全相同，RPC 无法区分它们，请在配置文件中直接设置 `summaryModel`。

配置可选。`/codex-compaction` 菜单会立即保存修改。手动编辑时，使用 Pi 已配置的服务商和模型 ID，保存后执行 `/reload` 刷新对话设置。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/extensions/pi-codex-compaction/config.json` |

设置了 `PI_CODING_AGENT_DIR` 时，用该目录替换 `~/.pi/agent`。文件须为 UTF-8 JSON，最大 16 KiB。

```json
{
  "version": 2,
  "remoteCompaction": { "enabled": true },
  "reasoningEffortUpdates": { "enabled": false },
  "summaryModel": {
    "provider": "openai-codex",
    "model": "gpt-6.1-sol",
    "thinkingLevel": "high"
  }
}
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `version` | integer | `2` | 写入非空配置时必填。 |
| `remoteCompaction.enabled` | boolean | `true` | `Remote Compaction V2`（`On`）优先尝试远程压缩。 |
| `reasoningEffortUpdates.enabled` | boolean | `false` | `Codex reasoning effort updates`（`Off`）控制普通对话和 V2 的思考等级更新。 |
| `summaryModel` | object | 省略（`Chat model`） | `Summary model` 只用于文字摘要。指定时须同时提供 `provider`、`model` 和 `thinkingLevel` 三个字符串。 |

扩展仍可读取版本 1 的配置。下次在菜单中保存时，已启用的 `fallback` 模型会迁移到 `summaryModel`，已关闭的选择会被清除。独立的 `@criogaid/pi-codex-reasoning-effort` 扩展已停用，请先卸载它，再在菜单中开启思考等级更新。

## 工作原理

| 情况 | 压缩结果 |
| --- | --- |
| V2 成功 | 保存加密检查点，保留近期消息。 |
| V2 已关闭、模型不支持，或首次生成检查点前请求失败 | Pi 生成文字摘要。 |
| 已有兼容检查点，确认 V2 遇到暂时故障且不再重试 | 保留检查点，补充一层文字摘要，只涵盖本次移出窗口的新消息。 |

如果故障恢复会丢失检查点，或指定的摘要模型失败，扩展会停止压缩，保留原有历史。

## 使用限制

- 只有服务商、API、基础地址和请求端点都匹配时，才能重放加密检查点。关闭 V2 后仍可重放，下一次文字压缩会丢弃加密历史。
- 默认只对 `openai-responses` 或 `openai-codex-responses` 中 ID 包含 `gpt`（不区分大小写）的模型尝试 V2。其他模型 ID 和自定义路径请参见[网关配置](docs/protocols.zh-CN.md#自定义网关)。
- 如果其他扩展隐藏了工具，但 Pi 返回的工具列表没有变化，V2 仍可能复用之前的工具声明。

## 开发

完成源码安装后，在仓库根目录运行。`check` 包含类型检查和测试，`pack:check` 可以单独验证打包内容和入口加载。

```sh
npm run typecheck -w packages/pi-codex-compaction
npm test -w packages/pi-codex-compaction
npm run pack:check -w packages/pi-codex-compaction
npm run check -w packages/pi-codex-compaction
```

[更新日志](CHANGELOG.md) · [反馈问题](https://github.com/Criogaid/pi-extensions/issues)

## 许可证

[MIT](LICENSE) · Narumi 和 Anthony · [第三方声明](https://github.com/Criogaid/pi-extensions/blob/main/THIRD_PARTY_NOTICES.md)
