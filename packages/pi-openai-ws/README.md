# pi-openai-ws

让 Pi 的 `openai` Provider 通过标准网关的 `/v1/responses` WebSocket 发送请求。已有模型、API Key 和 `models.json` 继续由 Pi 管理。扩展只接管 `openai` 下 API 为 `openai-responses` 的请求。

## 安装

本地开发和安装使用 Node.js 26。Pi 的本地包安装不会自动装依赖，请在仓库目录执行以下命令，并保留项目目录和依赖。

```sh
npm ci
pi install .
```

在 Pi 的 `settings.json` 中设置 `"transport": "websocket-cached"`。网关的 `baseUrl` 填到 `/v1`，扩展追加 `/responses`。公网请使用 HTTPS，WS 连接对应 WSS。安装或更新后在 Pi 里运行 `/reload`，也可以新开进程。

## 检查续接

在同一个会话连续提问两次，运行 `/ws` 查看新建连接、连接复用、全量请求、增量请求和回退次数。连接复用和增量续接分别统计。`/ws` 还显示上次协商的压缩方式和上次、累计成功写出的字节数。箭头左侧为 UTF-8 JSON 大小，右侧为写入期间套接字的字节增量，包含 WS 帧头和可能同时发送的控制帧，不含握手、TLS 及 IP 开销。这里不统计 HTTP 回退流量。服务端显示 WS 只能证明客户端到网关使用 WS，网关仍可能向上游发 HTTP。

| transport | 行为 |
| --- | --- |
| websocket-cached、auto | 优先 WS，前缀及请求参数匹配时发送父响应 ID 和新增输入 |
| websocket | 优先 WS，复用连接，发送完整输入 |
| sse、未传入 transport | 交由 Pi 原生 OpenAI Responses 实现 |

历史被编辑、压缩或工具定义变化时，可能重新发送全量输入。父响应失效时，可在预算内重试一次完整 WS 请求。WS 传输故障会让该会话的后续请求走 SSE。故障发生在输出前且仍有预算时，当前请求也可回退到 SSE。会话关闭时清理连接和统计。关闭缓存或没有会话 ID 时没有跨轮缓存统计。

设置 Pi 的 `retry.provider.maxRetries` 后，每次调用的 WS 生成帧和 HTTP POST 共用 `1 + maxRetries` 次发送机会。`maxRetries: 0` 只允许一次发送。WS 握手失败且尚未发送生成帧时，仍可用首次机会发送 HTTP POST。未设置时沿用原有的 WS 恢复和 HTTP 回退行为。

WS 路径沿用 Codex 的请求构造，包含 `store: false` 和加密推理内容请求。回退发送同一请求体的完整 JSON，显式选择 SSE 则使用标准适配器。不同网关对 Codex 字段的支持可能不同。其他 Provider（包括 `openai-codex`）不受这个注册影响。

### 握手与轮次状态

WS 握手成功后向 Pi 的 `after_provider_response` 提供 101 状态和响应头，复用连接时不重复发送。扩展读取握手或 `response.metadata.headers` 中的首个 `x-codex-turn-state`，同轮后续 WS 消息通过 `client_metadata` 携带，HTTP 回退及同轮 SSE 请求通过请求头携带。切换模型、认证、端点或结束本轮时隔离状态。网关未返回的状态无法从客户端补齐。

发送时先监听服务端消息和连接关闭，保留先到达的服务端错误。明确的 API 错误、取消、扩展回调失败和已经开始输出的中断不会转为 HTTP 重发。

## 开发和验证

```sh
npm run typecheck
npm test
npm run format
```

测试在回环地址启动模拟网关，使用测试凭据。CLI 测试用独立的 Pi 配置检查切换推理档位后的实际 WS 帧、模型 API 身份与命令注册。有同级目录 `pi-codex-compaction` 时还会组合加载两个插件，验证远程压缩、检查点重放和压缩后的增量续接。WS 适配器通过共享的 `@criogaid/pi-codex-reasoning-effort/rewritten` Symbol 标记已经处理过的推理档位。该标记随对象展开保留，不进入 JSON。其余测试覆盖工具、图片输入、上下文变化、异常恢复、会话清理、认证和端点隔离。卸载时使用 `pi remove` 加上 `pi list` 中的项目路径。

## 来源和维护

[src/transport.ts](src/transport.ts) 基于 [pi-ai v1.10.0 的 openai-codex-responses.ts](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/openai-codex-responses.ts)，原文件 SHA-256 为 `a5574246a1c9cfd7eee9615286cb33edf84641e1162e34fcd6c6772464007509`，授权见 [LICENSE](LICENSE)。

Pi 的 Codex 入口要求 ChatGPT 登录，底层 WS 函数没有独立导出。项目维护这部分适配源码，使用标准 Bearer 认证、网关 URL 和原模型 API 身份，按会话及端点和请求头摘要隔离连接。连接使用 `ws`，握手协商 `permessage-deflate`，发送时使用 [zlib 等级 4](src/transport.ts#L1067)。对端不支持压缩时仍可发送普通帧。共享的消息转换、事件解析和工具处理来自 pi-ai。包内 `#ai/*` 导入映射避免 Pi 源码加载器将子路径解析为根模块的文件路径。

升级 Pi 时对照上游传输实现，更新锁定的开发依赖并复跑 CLI 测试。当前验证环境为 Pi 1.10.0、Node.js 26.15.0、Windows。
