<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>为 OpenAI Responses 网关提供 WebSocket 增量续接。</strong><br />
    为 <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a> 提供持久连接、增量输入和 SSE 回退。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

**pi-openai-ws** 让 Pi 的 `openai` Provider（`openai-responses` API）通过网关的 `/v1/responses` WebSocket 发送请求。Pi 继续管理模型、API Key 和 `models.json`，并用内置的 OpenAI Responses 实现处理消息、工具调用和用量。其他 Provider（包括 `openai-codex`）不受影响。

## 快速开始

```bash
pi install git:github.com/Criogaid/pi-openai-ws
```

在 Pi 的 `settings.json` 中设置 `"transport": "websocket-cached"`，然后运行 `/reload` 或重启 Pi。网关 `baseUrl` 填到 `/v1`，扩展自动追加 `/responses`。公网请使用 HTTPS/WSS。

网关需要接受 Bearer 认证和 Codex 风格的请求字段，包括 `store: false` 和加密推理内容。网关日志中的 WS 只说明客户端到网关这一段使用了 WS。

## 传输模式

| `transport` | 行为 |
| --- | --- |
| `websocket-cached`、`auto` | 复用 WS。请求参数、历史前缀和上次输出都匹配时，只发送 `previous_response_id` 和新增输入。 |
| `websocket` | 复用 WS，每次发送完整输入。 |
| `sse`、未设置 | 直接交由 Pi 内置的 OpenAI Responses 实现。 |

编辑历史、压缩上下文或改变工具定义后，无法确认前缀匹配时会发完整输入。启用会话中途调整思考强度的模型保留初始强度，只在输入里记录变化。

## 回退与限制

- 在首个响应事件之前遇到 WS 传输故障时，可以回退到 HTTP SSE。已有输出时不会重发。
- **发送预算**由 WS 生成帧和 HTTP POST 共享。设置 `retry.provider.maxRetries` 后合计最多发送 `1 + maxRetries` 次。设为 `0` 时，未发帧的握手失败仍可发送一次 HTTP 请求。HTTP 重试由 Pi 处理，包括 `Retry-After`。
- 连接按会话、端点和认证请求头摘要划分，关闭会话时清理。每次新连接将 101 握手头交给 `after_provider_response`。

## 查看会话统计

运行 `/ws` 查看连接新建和复用次数、全量和增量请求、压缩、上行字节数、失败及回退次数。

## 开发

Pi 直接加载 [src/index.ts](src/index.ts)，使用宿主提供的 `pi-ai`，运行时依赖只有 `ws`。本地安装可执行 `npm ci` 和 `pi install .`。验证环境为 Pi 1.10.0 和 Node.js 26。

```bash
npm ci
npm run format
npm run typecheck
npm test
npm run test:package
```

测试使用本地模拟网关。同级目录存在 `pi-codex-compaction` 时还会运行联合测试。安装测试在临时副本中执行 `npm install --omit=dev --omit=peer`，再用 Pi 加载扩展并发送 WS 请求。

[更新日志](CHANGELOG.md) · [反馈问题](https://github.com/Criogaid/pi-openai-ws/issues) · [MIT 许可证](LICENSE)

卸载时使用 `pi remove` 加上 `pi list` 中的项目路径。
