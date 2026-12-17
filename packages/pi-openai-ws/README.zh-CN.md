<div align="center">
  <h1>@criogaid/pi-openai-ws</h1>
  <p>
    <strong>为 OpenAI Responses 网关提供 WebSocket 增量续接。</strong><br />
    为 <a href="https://github.com/earendil-works/pi">Pi</a> 提供持久连接、断线重连和临时 SSE 回退。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

**pi-openai-ws** 让 Pi 的 `openai` Provider（`openai-responses` API）通过网关的 `/v1/responses` WebSocket 发送请求。Pi 继续管理模型、API Key 和 `models.json`，并用内置的 OpenAI Responses 实现处理消息、工具调用和用量。其他 Provider（包括 `openai-codex`）不受影响。

**这个扩展只负责传输。** 思考强度和历史更新策略由 Pi 或其他扩展决定。WS 发送的请求体与 Pi 直接走 SSE 时一致，也会保留 `onPayload` 返回的替换内容。传输层只添加 `response.create` 帧类型、按需附带轮次状态，并在增量续接时用 `previous_response_id` 代替匹配的输入前缀。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-openai-ws
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-openai-ws
```

## 配置

本扩展沿用 Pi 的设置，无需单独的配置文件。

在 Pi 的 `settings.json` 中设置 `"transport": "websocket-cached"`，然后运行 `/reload` 或重启 Pi。网关 `baseUrl` 填到 `/v1`，由 Pi 使用的 SDK 解析 Responses 端点。公网请使用 HTTPS/WSS。

网关需要支持 Pi 和其他扩展生成的请求。WS 握手沿用 SDK 准备的认证和会话请求头，去掉 POST 专用头与 SDK 遥测头，设置 Responses WebSocket 的 beta 头，`originator` 默认为 `pi`。请求 ID 和追踪头只在握手时发送，改变它们不会触发重连。回退 HTTP 时沿用 SDK 的地址、请求头和完整请求体，按需补充轮次状态。即使重试，调用方的 `onPayload` 也只执行一次。

在支持 `Agent.proxyEnv` 的 Node.js 上，WS 使用 Pi 进程的代理设置（`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 或对应的小写变量）。未设置 HTTPS 代理时，WSS 沿用 HTTP 代理。修改代理设置后，连接和冷却状态按新配置隔离。WS 的代理排除规则由 Node 判断，匹配结果可能与 Pi 的 HTTP 客户端不同。自定义 `fetch` 只用于 HTTP。

## 传输模式

| `transport` | 行为 |
| --- | --- |
| `websocket-cached`、`auto` | 复用 WS。请求参数、历史前缀和上次输出都匹配时，只发送 `previous_response_id` 和新增输入。 |
| `websocket` | 复用 WS，每次发送完整输入。 |
| `sse`、未设置 | 直接交由 Pi 内置的 OpenAI Responses 实现。 |

Pi 会在上下文接近上限时调低 `max_output_tokens`，压缩请求也会省略这个字段。两种情况都可以继续增量发送。扩展按 `output_index` 顺序核对流中的 `response.output_item.done`，只有没收到这些事件时才使用终态响应的 `output`。编辑历史、压缩上下文或改变工具定义后，如果前缀不再匹配，就发送完整输入。

没有会话 ID 或设置了 `cacheRetention: "none"` 时，每次请求单独建连。缓存预热（`disableContinuation`）在对应连接冷却期间走 HTTP SSE，其余时间单独建连。预热不会改动主对话的连接、续接或冷却状态。

## 断线后会发生什么

- **尚未输出时**，普通断线、网络握手故障或流空闲超时会先换一条 WS 发完整输入，再失败才转 HTTP SSE。握手超时或收到 HTTP 拒绝时直接转 SSE。生命周期事件、元数据和空推理会暂存，换连接时丢弃。
- **连接到期时**，收到 60 分钟连接上限提示会用新 WS 重建，单次请求[最多两次](src/recovery.ts#L24)，不计为 WS 失败。仍然到期且发送预算允许时才转 SSE。父响应失效时只尝试一次全量重发。
- **已有输出时**，出现正文、非空推理、消息项或工具调用后，扩展不再重发。断线时保留已有内容和错误信息。连接到期的原始提示会交给 Pi 判断是否重试，下一次请求使用新连接。取消、回调异常和其他 WS API 错误也不会触发重发。
- **发送预算**由 WS 生成帧和 HTTP POST 共享。设置 `retry.provider.maxRetries` 后合计最多发送 `1 + maxRetries` 次。设为 `0` 时，未发帧的握手失败仍可发送一次 HTTP 请求。剩余预算内，HTTP 是否重试、何时重试由 Pi 决定，包括 429 额度错误、`x-should-retry` 和 `Retry-After` 的处理。
- **超时**分阶段处理。`websocketConnectTimeoutMs` 用于 [WS 握手](src/socket.ts#L10)。连接建立后，每次收到事件都会重置 `timeoutMs` 空闲计时器，包括尚未输出时暂存的事件。回退 HTTP 后沿用 Pi 的 SDK 超时设置和错误处理。
- **临时回退**后，[冷却时间](src/session.ts#L13-L15)从 30 秒起，连续回退时翻倍，最长 5 分钟。冷却中的请求直接走 SSE，不延长计时。冷却结束后的下一次请求再试 WS，成功后重置。连续 3 次因已有输出或发送预算耗尽而无法重发，也会进入冷却。关闭码 1009 或握手状态 [400、404、405、426、501](src/socket.ts#L11-L12) 直接使用最长冷却。
- **连接隔离**按会话、端点和认证请求头摘要划分，关闭会话时清理。连接[空闲 5 分钟后关闭，达到 45 分钟后在下次使用前轮换](src/session.ts#L11-L12)。每次新连接将 101 握手头交给 `after_provider_response`。同一轮内的 WS 和 HTTP 回退沿用 `x-codex-turn-state`，切换模型、端点、凭据或结束该轮后清除。

两种传输都由 Pi 生成 API 错误信息，保留 `response.failed` 的错误码和状态。遇到嵌套的 WS `error` 帧，扩展会在 SDK 抛出异常前把原始事件交给观察回调一次。为兼容网关，WS 及其 HTTP 回退都接受 `response.done` 作为完成事件，并将 `response.end_turn` 保留为 `endTurn`。传输故障会记入 `provider_transport_failure` 诊断。

## 查看会话统计

运行 `/ws` 查看最近使用的连接是否处于冷却、剩余秒数，以及本会话新建、复用、重连、全量和增量请求、失败及回退次数。上行统计比较 UTF-8 JSON 大小与套接字写入字节数，不含握手、TLS、IP 和 HTTP 回退。WS 协商 `permessage-deflate`（[zlib 等级 4](src/socket.ts#L13)），网关不支持时使用普通帧。

## 开发

Pi 直接加载 [src/index.ts](src/index.ts)，使用宿主提供的 `pi-ai`，运行时依赖只有 `ws`。验证环境为 Pi 1.10.0 和 Node.js 26。

```bash
# 在包目录中运行
npm run format
npm run typecheck
npm test
npm run test:package
```

测试使用本地模拟网关。同级目录存在 `pi-codex-compaction` 时还会运行联合测试。安装测试在临时副本中执行 `npm install --omit=dev --omit=peer`，再用 Pi 加载扩展并发送 WS 请求。

[更新日志](CHANGELOG.md) · [反馈问题](https://github.com/Criogaid/pi-extensions/issues) · [MIT 许可证](LICENSE)

卸载时使用 `pi remove` 加上 `pi list` 中的项目路径。
