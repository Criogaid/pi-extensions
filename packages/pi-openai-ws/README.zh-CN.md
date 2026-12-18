<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>让 <a href="https://github.com/earendil-works/pi">Pi</a> 在多轮对话中只向 OpenAI Responses 网关发送新增内容。</strong><br />
    复用 WebSocket 连接，断线后自动重连，必要时暂时改用 HTTP SSE。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **增量发送** — 历史和请求设置匹配时，用上一次的响应 ID 代替已经发送过的内容。
- **断线恢复** — 输出开始前可重连或改用 SSE，已有输出时保留已收到的内容和错误信息。
- **会话统计** — 用 `/ws` 查看连接复用次数、增量请求数、上传字节数和回退情况。

## 安装

本包尚未发布到 npm。需要 Pi 1.10.0 或更新版本（已验证的最早版本）和 Node.js 22.19 或更新版本。先安装 Pi，再用 Node.js 24 和 npm 11 从源码安装。网关须支持 `/v1/responses` 的 WebSocket 请求。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-openai-ws
```

## 快速开始

1. 在 Pi 的 `models.json` 中为 `openai` 设置网关地址，例如 `https://gateway.example.com/v1`，并在 Pi 中配置凭据。选择使用 `openai-responses` 的模型。
2. 按[配置](#配置)将 `transport` 设为 `websocket-cached`，执行 `/reload` 或重启 Pi。
3. 发送“请用一句话解释什么是缓存。”收到回复后执行 `/ws`。连接成功时会看到 `OpenAI WebSocket enabled` 和全量请求数。

## 使用方法

### 确认是否只发送了新增内容

在同一会话追问“举个例子。”如果请求设置、历史前缀和上次输出都匹配，扩展会发送 `previous_response_id` 和新增输入。再次运行 `/ws`，`incremental requests` 计数会增加。编辑历史、压缩上下文或更换工具后，如果内容不再匹配，下一次请求会发送完整输入。

### 查看连接状态

`/ws` 显示最近一条连接的状态。暂停期间，Pi 使用 HTTP 服务器发送事件（SSE），并显示距离重试还有多少秒。冷却从 30 秒开始，最长 5 分钟，结束后的下一次请求会再试 WebSocket。报告还列出本会话新建、复用、重连、全量请求、增量请求、失败和回退次数，以及压缩方式、上次和累计上传量。尚无统计时会显示 `No OpenAI WebSocket statistics available for this session yet.`

### 卸载

运行 `pi list` 找到安装路径，再将该路径传给 `pi remove`。

## 配置

扩展沿用 Pi 的设置，无需单独的配置文件。以下设置可选。受信任项目的设置优先于用户设置，Pi 会忽略未受信任项目的设置。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/settings.json` |
| 受信任的项目 | `<project>/.pi/settings.json` |

设置了 `PI_CODING_AGENT_DIR` 时，用该目录替换 `~/.pi/agent`。将示例合并到已有的 `settings.json`，再执行 `/reload` 或重启 Pi。

```json
{
  "transport": "websocket-cached"
}
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `transport` | string | `auto`（Pi 1.10.0） | 选择下表中的传输模式。 |
| `websocketConnectTimeoutMs` | number 或 `"disabled"` | `15000` | 握手超时毫秒数。设为 `0` 或 `"disabled"` 可禁用。 |
| `retry.provider.timeoutMs` | number | 未设置 | WebSocket 流空闲超时毫秒数，每次收到事件后重新计时。 |
| `retry.provider.maxRetries` | number | 未设置 | 设置后，WebSocket 生成帧和 HTTP POST 合计最多发送 `1 + maxRetries` 次。 |

| `transport` | 行为 |
| --- | --- |
| `websocket-cached`、`auto` | 复用连接，匹配时只发送新增输入。 |
| `websocket` | 复用连接，每次发送完整输入。 |
| `sse` | 直接使用 Pi 内置的 OpenAI Responses 实现。 |

Pi 会在未指定 `transport` 时将旧设置 `websockets: true` 迁移为 `websocket`，将 `false` 迁移为 `sse`。直接调用 SDK 时，如果调用方没有传入 `transport`，扩展会使用内置的 SSE 实现。

## 工作原理

Pi 管理模型、API 密钥和 `models.json`，由内置的 OpenAI Responses 实现处理消息、工具调用和用量。网关的 `baseUrl` 填到 `/v1`，SDK 会补全 Responses 路径。公网请使用 HTTPS/WSS。思考等级和历史更新由 Pi 或其他扩展控制。

[传输与故障恢复指南](docs/transport.zh-CN.md)介绍了握手请求头、代理、增量匹配、重试条件、错误处理和上传统计的计算方式。

## 使用限制

- 仅接管 `openai` 服务商的 `openai-responses` 请求。`openai-codex` 和其他服务商不受影响。网关须能处理 Pi 和其他扩展生成的请求。
- 没有会话 ID 或设置了 `cacheRetention: "none"` 时，每次请求都单独建连。
- 扩展一旦收到正文、非空推理、消息项或工具调用，就不会重发该请求。

## 开发

Pi 直接加载 [src/index.ts](src/index.ts)，使用宿主提供的 `pi-ai`，运行时依赖只有 `ws`。验证环境为 Pi 1.10.0 和 Node.js 26。

在仓库根目录运行。按需用 `format` 格式化源码和测试。`check` 包含格式检查、类型检查、测试和安装验证。

```sh
npm run format -w packages/pi-openai-ws
npm run typecheck -w packages/pi-openai-ws
npm test -w packages/pi-openai-ws
npm run test:package -w packages/pi-openai-ws
npm run check -w packages/pi-openai-ws
```

测试使用本地模拟网关。同级目录存在 [pi-codex-compaction](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-codex-compaction/README.zh-CN.md) 时还会运行联合测试。安装测试在临时副本中执行 `npm install --omit=dev --omit=peer`，再用 Pi 加载扩展并发送 WS 请求。

[更新日志](CHANGELOG.md) · [反馈问题](https://github.com/Criogaid/pi-extensions/issues)

## 许可证

[MIT](LICENSE) · Earendil Inc. · [第三方声明](https://github.com/Criogaid/pi-extensions/blob/main/THIRD_PARTY_NOTICES.md)
