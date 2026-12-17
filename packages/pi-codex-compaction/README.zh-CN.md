<div align="center">
  <h1>@criogaid/pi-codex-compaction</h1>
  <p>
    <strong>在 <a href="https://github.com/earendil-works/pi">Pi</a> 中使用 Codex Remote Compaction V2。</strong><br />
    用当前对话模型远程压缩，也可以单独指定生成文字摘要的模型。
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/v/@criogaid/pi-codex-compaction" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/npm/l/@criogaid/pi-codex-compaction" alt="license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 安装

```sh
pi install npm:@criogaid/pi-codex-compaction
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-codex-compaction
```

## 快速开始

需要 Pi 1.5.0 或更新版本。安装后执行 `/compact`，也可以等 Pi 自动压缩。V2 默认开启。

## 工作方式

| 情况 | 处理方式 |
| --- | --- |
| V2 成功 | 保存加密检查点，保留近期消息。 |
| V2 已关闭、模型不支持，或首次生成检查点前请求失败 | 使用 Pi 原生文字摘要。 |
| 已有兼容的检查点，V2 遇到暂时故障 | 保留检查点，只对本次移出上下文窗口的新消息生成文字摘要。 |

如果故障恢复会丢失检查点，或指定的摘要模型失败，本次压缩停止。当前对话模型和思考等级保持不变。

## 配置

执行 `/codex-compaction` 打开设置菜单。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `Remote Compaction V2` | On | 优先尝试 V2 远程压缩。 |
| `Codex reasoning effort updates` | Off | 在普通对话和 V2 请求的历史中记录思考等级变化。 |
| `Summary model` | Chat model | 单独选择生成文字摘要的模型和思考等级。 |

设置了 `PI_CODING_AGENT_DIR` 时，它会替换下方的 `~/.pi/agent`。菜单将设置保存到 `~/.pi/agent/extensions/pi-codex-compaction/config.json`。手动编辑时使用 Pi 中的服务商和模型 ID，保存后执行 `/reload` 刷新对话设置。省略 `summaryModel` 即使用当前对话模型。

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

## 持续模式

使用 `openai-responses` 的 `gpt-6.3-astra` 时，执行 `/persistent` 开启当前会话的持续推理，再次执行即可关闭。页脚显示 `Persistent` 和剩余时间。切换模型或重载 Pi 后自动关闭。

开启时，扩展根据模型的 `baseUrl` 选择协议。在 SSE 和 WebSocket 之间切换会保留持续模式和历史记录。

- 与 `https://api.openai.com` 同源的地址（包括 `/v1`）使用[公开 Responses API](https://developers.openai.com/api/docs/guides/persistent-reasoning)，由服务端提供时钟并管理截止时间。
- 其他地址使用 Codex 协议。扩展把当前思考等级设为 `disabled`，提供本地工具 `clock.curr_time` 和 `clock.sleep`。同一任务每满 12 小时，在下一次请求模型时刷新 24 小时预算。长时间运行可能增加费用。

如需覆盖默认协议或为其他 `openai-responses` 模型 ID 开启持续模式，在 Pi 的 `models.json` 中，将模型或对应 `modelOverrides` 条目下的 `compat.persistentReasoning.protocol` 设为 `"responses"` 或 `"codex"`。配置无效时无法开启持续模式。例如，支持公开协议的网关可在服务商配置中加入以下内容。

```json
{
  "modelOverrides": {
    "gpt-6.3-astra": { "compat": { "persistentReasoning": { "protocol": "responses" } } }
  }
}
```

## 自定义网关

使用 `openai-responses` 或 `openai-codex-responses` 时，模型 ID 包含 `gpt`（不区分大小写）就会尝试 V2。其他模型 ID 可以在 Pi 的 `models.json` 中声明支持 V2。

```json
{
  "providers": {
    "custom-codex": {
      "baseUrl": "https://gateway.example.com/v1",
      "api": "openai-responses",
      "apiKey": "$CUSTOM_CODEX_API_KEY",
      "models": [
        { "id": "custom-model", "compat": { "remoteCompaction": { "protocol": "v2" } } }
      ]
    }
  }
}
```

如需自定义请求路径，将 `remoteCompaction.endpoint` 设为与 `baseUrl` 同源的 URL。

## 使用限制

- 加密检查点只能在相同的服务商、API 和请求地址下重放。关闭 V2 后，已有检查点仍可使用，下一次文字压缩会丢弃其中的加密历史。
- 使用 `openai-responses` 默认端点时，V2 跟随 Pi 的传输设置。选择 `auto` 或 `websocket-cached` 时，如果历史前缀和请求设置一致，支持 WebSocket 续接的服务商可只发送新增内容。自定义压缩端点和 `openai-codex-responses` 使用 SSE。
- 如果其他扩展隐藏工具后，Pi 返回的工具信息没有变化，V2 仍可能复用原来的声明。
- `/compact` 后附加的要求只对文字摘要生效。
- 独立的 `@criogaid/pi-codex-reasoning-effort` 扩展已停用。请移除旧扩展，再通过 `/codex-compaction` 开启推理强度更新。

## 开发

在包目录运行 `npm run typecheck`、`npm test`、`npm run pack:check`。

## 许可证

[MIT](LICENSE)
