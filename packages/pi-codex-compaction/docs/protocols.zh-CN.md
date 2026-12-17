# 远程压缩与持续推理协议

[English](protocols.md) · 简体中文

[返回使用说明](../README.zh-CN.md#使用方法)

Pi 从用户目录的 `models.json` 读取网关和模型声明，默认路径为 `~/.pi/agent/models.json`。设置了 `PI_CODING_AGENT_DIR` 时改用该目录。把示例合并到已有配置，保存后执行 `/reload`。远程压缩和持续推理各有独立的协议设置。

## 自定义网关

默认情况下，使用 `openai-responses` 或 `openai-codex-responses` 且 ID 包含 `gpt`（不区分大小写）的模型会尝试 V2。扩展检查模型 ID，不看显示名称。其他 ID 可以通过 `compat.remoteCompaction.protocol` 声明支持 V2。网关本身也必须支持这个协议。

替换示例地址和模型 ID，并在启动 Pi 前设置环境变量 `CUSTOM_CODEX_API_KEY`。本例会向 `https://gateway.example.com/v1/responses` 发送压缩请求。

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

如果网关另有压缩路径，在 `remoteCompaction` 中加入 `endpoint`，值为完整 URL。协议、主机和端口须与认证后实际使用的 `baseUrl` 一致。地址只接受 HTTP 或 HTTPS，不能含用户名、密码、查询参数或片段。显式声明优先，协议或端点无效时，即使 ID 含有 `gpt` 也不会尝试 V2。

## 传输与恢复

npm 版 0.6.0 通过 SSE 发送 V2 请求。源码版使用 `openai-responses` 默认端点时，V2 遵循 Pi 的 `transport` 设置。使用 `auto` 或 `websocket-cached` 时，如果服务商支持 WebSocket 续接，且历史前缀和请求设置匹配，V2 可以复用连接，只发送新增输入。显式指定压缩端点或使用 `openai-codex-responses` 时仍走 SSE。

例如，已有检查点 A，几轮对话后再次压缩。若 V2 遇到暂时故障且不再重试，摘要模型只会收到新移出窗口的消息，读不到 A 的加密内容。下次请求会依次重放 A、补充的文字摘要和近期消息。若无法核实历史边界、没有可供摘要的新消息或遇到永久错误，本次压缩停止，保留 A。

关闭 V2 或换用不支持 V2 的模型后，下次文字压缩无法保留加密历史。源码版会在压缩前警告。要找回原检查点，可通过 `/tree` 回到压缩前的位置，再使用原来的后端。

## 持续推理（仅源码版）

在 `openai-responses` 的 `gpt-6.3-astra` 上执行 `/persistent` 时，扩展根据模型的 `baseUrl` 选择协议。切换 SSE 和 WebSocket 会保留持续模式和历史记录。

| 地址 | 协议 | 时钟和截止时间 |
| --- | --- | --- |
| 与 `https://api.openai.com` 同源的地址，包括 `/v1` | [公开 Responses API](https://developers.openai.com/api/docs/guides/persistent-reasoning) | 服务端提供时钟并管理截止时间。 |
| 其他来源 | Codex | 扩展发送 `disabled` 作为当前推理强度，提供本地工具 `clock.curr_time` 和可中断的 `clock.sleep`。 |

使用 Codex 协议时，同一任务每满 12 小时，下一次模型请求会刷新 24 小时的时间预算。长时间运行可能增加费用。

两个本地工具均保持 `model-only`，CodeMode 无法调用。Pi 会在历史记录中过滤它们的常规工具声明。调用成功时，`tool_execution_end` 事件中的 `result.structuredContent` 符合各自的 `outputSchema`。

- `clock.curr_time` 向模型显示的文本形如 `It is 2026-12-17 09:15:49 UTC.`。事件的 `utc` 用精确到毫秒的 ISO 8601 字符串表示同一时刻，例如 `2026-12-17T09:15:49.123Z`。
- `clock.sleep` 接受 1 到 43,200,000 之间的整数 `duration_ms`。模型会看到实际耗时（秒）和 `Sleep completed.` 或 `Sleep interrupted by new input.`。事件提供实测毫秒数 `elapsedMs`（number）和中断标记 `interrupted`（boolean）。针对当前任务的即时输入会中断等待，排队的后续任务会等当前任务结束。取消会话会终止调用。

若网关支持公开协议，可将下面这段配置合并到对应的服务商条目中。也可以直接在模型条目上设置 `compat.persistentReasoning.protocol`。这两种方式都可以覆盖默认协议，或为其他 `openai-responses` 模型 ID 开启持续推理。

```json
{
  "modelOverrides": {
    "gpt-6.3-astra": { "compat": { "persistentReasoning": { "protocol": "responses" } } }
  }
}
```

只接受 `"responses"` 和 `"codex"`。声明无效时无法开启持续模式。
