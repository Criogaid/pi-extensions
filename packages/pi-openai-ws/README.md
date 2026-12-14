<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>Incremental WebSocket transport for OpenAI Responses gateways.</strong><br />
    Persistent connections, delta continuation, and automatic SSE fallback for <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a>.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

**pi-openai-ws** routes Pi's `openai` provider (`openai-responses` API) over a standard gateway's `/v1/responses` WebSocket endpoint. Existing models, API keys, and `models.json` stay managed by Pi, and other providers (including `openai-codex`) remain untouched.

## Why

- **Incremental continuation.** Reuses WebSocket connections and sends only `previous_response_id` plus new input when the history prefix and request parameters match.
- **Compressed frames.** Negotiates `permessage-deflate` ([zlib level 4](src/transport.ts#L1067)) on uplink frames and falls back to uncompressed frames when unsupported.
- **Automatic SSE fallback.** Falls back to HTTP SSE on WebSocket transport errors before output begins, sharing the `retry.provider.maxRetries` send budget.
- **Turn-state continuity.** Forwards the 101 handshake to `after_provider_response` and propagates `x-codex-turn-state` across same-turn WebSocket messages and HTTP fallback.
- **No provider config churn.** Works with your existing `openai` configuration and standard Bearer authentication.

## Quick start

```bash
git clone https://github.com/Criogaid/pi-openai-ws.git
cd pi-openai-ws
npm ci
pi install .
```

Set `"transport": "websocket-cached"` in Pi's `settings.json`, then run `/reload` (or start a new Pi session).

> [!NOTE]
> Local Pi package installs do not install dependencies automatically; run `npm ci` with Node.js 26 and keep the repository directory intact. Set your gateway `baseUrl` up to `/v1` (the extension appends `/responses`), and use HTTPS/WSS on public networks.

## Transport modes

| `transport` | Behavior |
| --- | --- |
| `websocket-cached`, `auto` | Prefers WebSocket; sends `previous_response_id` and incremental input when prefix and parameters match. |
| `websocket` | Prefers WebSocket and reuses connections, sending full input on each request. |
| `sse`, omitted | Uses Pi's built-in OpenAI Responses implementation. |

## Inspecting sessions

Run `/ws` in a Pi session to inspect connection creation/reuse, full vs. incremental requests, `permessage-deflate` negotiation, upload byte counts (UTF-8 JSON payload → socket bytes written, excluding handshake/TLS/IP overhead and HTTP fallback), and failure/fallback counts.

## Fallback & limits

- **Full-context recovery:** History edits, compaction, tool definition changes, or an expired parent response fall back to sending full input.
- **Retry budget:** When `retry.provider.maxRetries` is set, WebSocket generation frames and HTTP POSTs share `1 + maxRetries` send attempts (`0` allows one send; a handshake failure before sending a frame can still use that attempt for HTTP). Explicit API errors, aborts, callback failures, and mid-stream interruptions are not retried over HTTP.
- **Session isolation:** Connections and stats are isolated per session, endpoint, and auth/header digest, and cleared on `session_shutdown`. Turn state (`x-codex-turn-state`) is isolated across model, auth, endpoint, and turn boundaries.
- **Gateway compatibility:** The WebSocket path uses Codex-style request fields (`store: false` and encrypted reasoning content); support varies by gateway. Seeing WebSocket at the gateway only confirms the client-to-gateway hop.

## Development

```bash
npm run typecheck
npm test
npm run format
```

[`src/transport.ts`](src/transport.ts) is adapted from [pi-ai v1.10.0 `openai-codex-responses.ts`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/openai-codex-responses.ts). Verified on Pi 1.10.0 and Node.js 26. To uninstall, run `pi remove` with the path shown in `pi list`.

Questions and bug reports go to [GitHub issues](https://github.com/Criogaid/pi-openai-ws/issues). Pull requests are welcome.

## License

[MIT](LICENSE)
