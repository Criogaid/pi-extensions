<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>Incremental WebSocket transport for OpenAI Responses gateways.</strong><br />
    Persistent connections, incremental input, and SSE fallback for <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a>.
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

If a history edit, compaction, or tool change breaks the match, the extension sends full input. Models supporting mid-conversation effort updates keep the initial effort as the baseline and record only changes in the input.

## Fallback and limits

- WS transport failures before the first response event can fall back to HTTP SSE. Partial output is never replayed.
- **Send budget.** When `retry.provider.maxRetries` is set, WS generation frames and HTTP POSTs together are limited to `1 + maxRetries`. With `0`, a handshake that sends no frame still leaves one HTTP attempt. Pi handles HTTP retries, including `Retry-After`.
- Connections are scoped to the session, endpoint, and auth/header digest and cleared on session shutdown. Each new connection reports status 101 and handshake headers to `after_provider_response`.

## Inspecting sessions

Run `/ws` to inspect connection creation and reuse, full and incremental requests, compression, bytes uploaded, failures and fallbacks.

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
