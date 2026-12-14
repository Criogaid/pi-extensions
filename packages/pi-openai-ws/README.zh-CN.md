<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>为 OpenAI Responses 网关提供 WebSocket 增量续接。</strong><br />
    为 <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a> 提供持久连接、增量输入和自动 SSE 回退。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

**pi-openai-ws** 让 Pi 的 `openai` Provider（`openai-responses` API）通过标准网关的 `/v1/responses` WebSocket 发送请求。已有模型、API Key 和 `models.json` 继续由 Pi 管理，其他 Provider（包括 `openai-codex`）不受影响。

## 为什么用

- **增量续接。** 复用 WebSocket 连接，历史前缀和请求参数匹配时仅发送 `previous_response_id` 和新增输入。
- **帧压缩传输。** 握手协商 `permessage-deflate`（[zlib 等级 4](src/transport.ts#L1067)），对端不支持时自动发送普通帧。
- **自动回退 SSE。** WebSocket 在输出前发生传输故障时自动回退到 HTTP SSE，并与 `retry.provider.maxRetries` 共用发送预算。
- **轮次状态透传。** 握手成功后向 `after_provider_response` 提供 101 响应头，并在同轮 WS 消息和 HTTP 回退中透传 `x-codex-turn-state`。
- **零配置迁移。** 沿用现有的 `openai` 配置与标准 Bearer 认证。

## 快速开始

```bash
git clone https://github.com/Criogaid/pi-openai-ws.git
cd pi-openai-ws
npm ci
pi install .
```

在 Pi 的 `settings.json` 中设置 `"transport": "websocket-cached"`，然后运行 `/reload`（或重启 Pi）。

> [!NOTE]
> Pi 的本地包安装不会自动安装依赖，请使用 Node.js 26 运行 `npm ci` 并保留仓库目录。网关 `baseUrl` 填到 `/v1`（扩展自动追加 `/responses`），公网请使用 HTTPS/WSS。

## 传输模式

| `transport` | 行为 |
| --- | --- |
| `websocket-cached`、`auto` | 优先 WS；前缀及请求参数匹配时发送 `previous_response_id` 和新增输入。 |
| `websocket` | 优先 WS 并复用连接，每次发送完整输入。 |
| `sse`、未设置 | 交由 Pi 内置的 OpenAI Responses 实现。 |

## 查看会话统计

在 Pi 会话中运行 `/ws`，查看新建/复用连接数、全量/增量请求数、`permessage-deflate` 压缩协商状态、上次与累计上行字节数（UTF-8 JSON → 套接字实际写出字节，不含握手/TLS/IP 开销与 HTTP 回退流量）以及失败和回退次数。

## 回退与限制

- **全量恢复：** 历史被编辑、压缩、工具定义变化或父响应失效时，自动回退发送全量输入。
- **重试预算：** 设置 `retry.provider.maxRetries` 后，WS 生成帧和 HTTP POST 共用 `1 + maxRetries` 次发送机会（`0` 仅允许一次；握手失败且未发帧时仍可用首次机会走 HTTP）。明确的 API 错误、取消、回调失败和已开始输出的中断不会转 HTTP 重发。
- **会话隔离：** 连接和统计按会话、端点与认证/请求头摘要隔离，并在 `session_shutdown` 时清理。轮次状态（`x-codex-turn-state`）在切换模型、认证、端点或结束本轮时隔离。
- **网关兼容性：** WS 路径使用 Codex 风格请求字段（`store: false` 和加密推理内容），不同网关支持度可能不同；网关侧显示 WS 仅代表客户端到网关使用 WS。

## 开发

```bash
npm run typecheck
npm test
npm run format
```

[`src/transport.ts`](src/transport.ts) 基于 [pi-ai v1.10.0 的 `openai-codex-responses.ts`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/openai-codex-responses.ts) 适配。当前验证环境为 Pi 1.10.0、Node.js 26。卸载时使用 `pi remove` 加上 `pi list` 中的项目路径。

提问和报告缺陷请到 [GitHub issues](https://github.com/Criogaid/pi-openai-ws/issues)。欢迎提交 pull request。

## 许可证

[MIT](LICENSE)
