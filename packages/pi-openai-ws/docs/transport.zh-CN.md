# WebSocket 传输与故障恢复

[English](transport.md) · 简体中文

[返回配置](../README.zh-CN.md#配置)

## 请求与握手

**这个扩展只负责传输。** 思考强度和历史更新策略由 Pi 或其他扩展决定。WS 发送的请求体与 Pi 直接走 SSE 时一致，也会保留 `onPayload` 返回的替换内容。传输层只添加 `response.create` 帧类型、按需附带轮次状态，并在增量续接时用 `previous_response_id` 代替匹配的输入前缀。

网关需要支持 Pi 和其他扩展生成的请求。WS 握手沿用 SDK 准备的认证和会话请求头，去掉 POST 专用头与 SDK 遥测头，`originator` 默认为 `pi`。请求 ID 和追踪头只在握手时发送，改变它们不会触发重连。回退 HTTP 时沿用 SDK 的地址、请求头和完整请求体，按需补充轮次状态。即使重试，调用方的 `onPayload` 也只执行一次。

握手中 `openai-beta` 的值为 `responses_websockets=2026-02-06`。每条新连接都会把状态码 101 和握手响应头传给 `after_provider_response`。

## 代理

在支持 `Agent.proxyEnv` 的 Node.js 上，WS 使用 Pi 进程的代理设置（`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 或对应的小写变量）。未设置 HTTPS 代理时，WSS 沿用 HTTP 代理。修改代理设置后，连接和冷却状态按新配置隔离。WS 的代理排除规则由 Node 判断，匹配结果可能与 Pi 的 HTTP 客户端不同。自定义 `fetch` 只用于 HTTP。

## 增量续接

使用 `auto` 或 `websocket-cached` 时，扩展先核对请求设置、历史前缀和上次输出。三者匹配时，下一帧用 `previous_response_id` 引用上次响应，输入中只保留新增消息。

Pi 会在上下文接近上限时调低 `max_output_tokens`，压缩请求也会省略这个字段。两种情况都可以继续增量发送。扩展按 `output_index` 顺序核对流中的 `response.output_item.done`，只有没收到这些事件时才使用终态响应的 `output`。编辑历史、压缩上下文或改变工具定义后，如果前缀不再匹配，就发送完整输入。

没有会话 ID 或设置了 `cacheRetention: "none"` 时，每次请求单独建连。缓存预热（`disableContinuation`）在对应连接冷却期间走 HTTP SSE，其余时间单独建连。预热不会改动主对话的连接、续接或冷却状态。

## 断线与重试

- **尚未输出时** — 若还有发送次数，普通断线、网络握手故障或流空闲超时会先换一条 WS 发完整输入，再失败才转 HTTP SSE。握手超时或收到 HTTP 拒绝时直接转 SSE。生命周期事件、元数据和空推理会暂存，换连接时丢弃。
- **连接到期时** — 若还有发送次数，收到 60 分钟连接上限提示会用新 WS 重建，单次请求[最多两次](../src/pi/recovery.ts#L24)，不计为 WS 失败。仍然到期且发送预算允许时才转 SSE。父响应失效时只尝试一次全量重发。
- **已有输出时** — 出现正文、非空推理、消息项或工具调用后，扩展不再重发。断线时保留已有内容和错误信息。连接到期的原始提示会交给 Pi 判断是否重试，下一次请求使用新连接。取消、回调异常和其他 WS API 错误也不会触发重发。

## 发送次数与超时

- **发送预算** — 由 WS 生成帧和 HTTP POST 共享。设置 `retry.provider.maxRetries` 后合计最多发送 `1 + maxRetries` 次。设为 `0` 时，未发帧的握手失败仍可发送一次 HTTP 请求。剩余预算内，HTTP 是否重试、何时重试由 Pi 决定，包括 429 额度错误、`x-should-retry` 和 `Retry-After` 的处理。
- **超时** — `websocketConnectTimeoutMs` 用于 [WS 握手](../src/pi/socket.ts#L10)，默认 15 秒。连接建立后，每次收到事件都会重置 `timeoutMs` 空闲计时器，包括尚未输出时暂存的事件。回退 HTTP 后沿用 Pi 的 SDK 超时设置和错误处理。

## 冷却与连接隔离

- **临时回退** — [冷却时间](../src/pi/session.ts#L13-L15)从 30 秒起，连续回退时翻倍，最长 5 分钟。冷却中的请求直接走 SSE，不延长计时。冷却结束后的下一次请求再试 WS，成功后重置。连续 3 次因已有输出或发送预算耗尽而无法重发，也会进入冷却。关闭码 1009 或握手状态 [400、404、405、426、501](../src/pi/socket.ts#L11-L12) 直接使用最长冷却。
- **连接隔离** — 按会话、端点和认证请求头摘要划分，关闭会话时清理。连接[空闲 5 分钟后关闭，达到 45 分钟后在下次使用前轮换](../src/pi/session.ts#L11-L12)。同一轮内的 WS 和 HTTP 回退沿用 `x-codex-turn-state`，切换模型、端点、凭据或结束该轮后清除。

## 网关事件与错误

两种传输都由 Pi 生成 API 错误信息，保留 `response.failed` 的错误码和状态。遇到嵌套的 WS `error` 帧，扩展会在 SDK 抛出异常前把原始事件交给观察回调一次。为兼容网关，WS 及其 HTTP 回退都接受 `response.done` 作为完成事件，并将 `response.end_turn` 保留为 `endTurn`。传输故障会记入 `provider_transport_failure` 诊断。

## 上传统计

运行 `/ws` 查看最近使用的连接是否处于冷却、剩余秒数，以及本会话新建、复用、重连、全量和增量请求、失败及回退次数。上行统计比较 UTF-8 JSON 大小与套接字写入字节数，不含握手、TLS、IP 和 HTTP 回退。WS 协商 `permessage-deflate`（[zlib 等级 4](../src/pi/socket.ts#L13)），网关不支持时使用普通帧。
