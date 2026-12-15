<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>Incremental WebSocket transport for OpenAI Responses gateways.</strong><br />
    Persistent connections, automatic reconnection, and temporary SSE fallback for <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a>.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

**pi-openai-ws** routes Pi's `openai` provider (`openai-responses` API) over a gateway's `/v1/responses` WebSocket endpoint. Pi manages your models, API keys, and `models.json`. Its built-in OpenAI Responses provider handles messages, tool calls, and usage. Other providers, including `openai-codex`, remain unchanged.

## Quick start

```bash
pi install git:github.com/Criogaid/pi-openai-ws
```

Set `"transport": "websocket-cached"` in Pi's `settings.json`, then run `/reload` or restart Pi. Set your gateway `baseUrl` up to `/v1`. The extension appends `/responses`. Use HTTPS/WSS on public networks.

The gateway must accept Bearer authentication and Codex-style request fields, including `store: false` and encrypted reasoning content. WebSocket activity at the gateway confirms only the client-to-gateway hop.

## Transport modes

| `transport` | Behavior |
| --- | --- |
| `websocket-cached`, `auto` | Reuse WS. Send `previous_response_id` and only new input when request settings, history prefix, and the previous output match. |
| `websocket` | Reuse WS and send full input on each request. |
| `sse`, omitted | Go directly to Pi's built-in OpenAI Responses provider. |

Pi can lower `max_output_tokens` as the context fills, and compaction requests can omit it. Both still allow incremental input. The extension checks previous output against streamed `response.output_item.done` items in `output_index` order. It uses the terminal response's `output` only when no such events arrived. If a history edit, compaction, or tool change breaks the match, the extension sends full input.

Models supporting mid-conversation effort updates keep the initial effort as the baseline and record only changes in the input. Cache warming (`disableContinuation`) uses HTTP SSE during the matching connection's cooldown and a separate WS otherwise. It leaves the conversation's connection, continuation, and cooldown intact.

## How recovery works

- **Before output**, a disconnect, network handshake failure, or idle timeout gets one fresh WS attempt with full input. If that fails, the request falls back to HTTP SSE. A handshake timeout or HTTP rejection goes straight to SSE. Lifecycle events, metadata, and empty reasoning are buffered and discarded if the attempt is replaced.
- **At the 60-minute connection limit**, the extension opens a fresh socket [up to twice per request](src/recovery.ts#L24). Expiration does not count as a WS failure. A further expiration falls back to SSE if the send budget permits. A missing parent response gets one full resend.
- **After output**, the extension never replays a request once it sees text, nonempty reasoning, a message item, or a tool call. Interruptions preserve partial content and the error. Pi can recognize the original connection-limit message and retry on a new socket. Cancellation, callback failures, and other WS API errors also stop the request.
- **Send budget.** When `retry.provider.maxRetries` is set, WS generation frames and HTTP POSTs together are limited to `1 + maxRetries`. With `0`, a handshake that sends no frame still leaves one HTTP attempt. Pi handles HTTP retries, including `Retry-After`.
- **Temporary fallback.** The [cooldown](src/session.ts#L14-L16) starts at 30 seconds and doubles on consecutive fallbacks up to five minutes. Requests during the pause use SSE without extending it. The next request after expiry tries WS. Success resets the backoff. Three consecutive interruptions also start a pause if output has begun or the send budget is exhausted. Close code 1009 and [handshake statuses 400, 404, 405, 426, and 501](src/socket.ts#L9-L10) use the longest pause immediately.
- **Isolation.** Connections and cooldowns are scoped to the session, endpoint, and auth/header digest and cleared on session shutdown. Sockets [close after five idle minutes and rotate before reuse at 45 minutes](src/session.ts#L12-L13). Each new connection reports status 101 and handshake headers to `after_provider_response`. Same-turn WS and HTTP fallback requests propagate `x-codex-turn-state` until the model, endpoint, credentials, or turn changes.

## Inspecting sessions

Run `/ws` to see whether the last connection is paused, seconds remaining, and session totals for new connections, reuse, reconnects, full and incremental requests, failures, and fallbacks. Upload counts compare UTF-8 JSON payloads with socket bytes written, excluding handshake, TLS, IP, and HTTP fallback traffic. WS negotiates `permessage-deflate` ([zlib level 4](src/socket.ts#L11)) and uses uncompressed frames when unavailable.

## Development

Pi loads [src/index.ts](src/index.ts) directly and supplies `pi-ai`. The only runtime dependency is `ws`. To install locally, run `npm ci` and `pi install .`. Verified with Pi 1.10.0 and Node.js 26.

```bash
npm ci
npm run format
npm run typecheck
npm test
npm run test:package
```

Tests use a local mock gateway. The compaction integration test runs when a sibling `pi-codex-compaction` checkout is present. The package test runs `npm install --omit=dev --omit=peer` in a temporary copy, then loads it through Pi and sends a WS request.

[Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Criogaid/pi-openai-ws/issues) · [MIT license](LICENSE)

To uninstall, run `pi remove` with the path shown in `pi list`.
