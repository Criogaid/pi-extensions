<div align="center">
  <h1>pi-openai-ws</h1>
  <p>
    <strong>Send only new input to an OpenAI Responses gateway as your <a href="https://github.com/earendil-works/pi">Pi</a> conversation grows.</strong><br />
    Reuse a WebSocket connection, reconnect after interruptions and fall back to HTTP SSE when needed.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Incremental requests** — Use the previous response ID in place of history you already sent when the conversation and settings match.
- **Recovery** — Reconnect or switch to SSE before output begins. Keep partial output and the error if the stream breaks later.
- **Session statistics** — Check connection reuse, incremental requests, uploaded bytes and fallbacks with `/ws`.

## Installation

This package is unpublished. Requires Pi 1.10.0 or later, the oldest version it is verified with, and Node.js 22.19 or later. Install Pi first, then install from source with Node.js 24 and npm 11. Your gateway must support WebSocket requests at `/v1/responses`.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-openai-ws
```

## Quick start

1. Set the gateway URL for `openai` in Pi’s `models.json`, for example `https://gateway.example.com/v1`. Configure credentials in Pi and select an `openai-responses` model.
2. Set `transport` to `websocket-cached` as shown in [Configuration](#configuration). Run `/reload` or restart Pi.
3. Ask “What is a cache in one sentence?” After the reply, run `/ws`. A successful connection shows `OpenAI WebSocket enabled` and a count of full requests.

## Usage

### Check that Pi sent only new input

In the same session, ask “Can you give me an example?” If the request settings, history prefix and previous output match, the extension sends `previous_response_id` and the new input. Run `/ws` again to see the `incremental requests` count increase. If editing history, compacting the conversation or changing tools breaks the match, the next request sends full input.

### Inspect connection status

`/ws` reports the most recent connection’s status. During a pause, Pi uses HTTP server-sent events (SSE) and shows seconds until retry. The cooldown starts at 30 seconds and tops out at five minutes. The first request after it expires tries WebSocket again. The report also shows session totals for new connections, reuse, reconnects, full and incremental requests, failures and fallbacks, plus compression and the last and total upload sizes. Before statistics are available, it shows `No OpenAI WebSocket statistics available for this session yet.`

### Uninstall

Run `pi list` to find the installation path and pass that path to `pi remove`.

## Configuration

The extension uses Pi’s settings and needs no separate file. The following settings are optional. Trusted project settings override user settings. Pi ignores settings from untrusted projects.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/settings.json` |
| Trusted project | `<project>/.pi/settings.json` |

If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Merge this example into your existing `settings.json`, then run `/reload` or restart Pi.

```json
{
  "transport": "websocket-cached"
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `transport` | string | `auto` (Pi 1.10.0) | Choose a mode from the table below. |
| `websocketConnectTimeoutMs` | number or `"disabled"` | `15000` | Handshake timeout in milliseconds. Use `0` or `"disabled"` to disable it. |
| `retry.provider.timeoutMs` | number | Unset | WebSocket idle timeout in milliseconds. Each event resets it. |
| `retry.provider.maxRetries` | number | Unset | When set, limits WebSocket generation frames and HTTP POSTs together to `1 + maxRetries` sends. |

| `transport` | Behavior |
| --- | --- |
| `websocket-cached`, `auto` | Reuse the socket and send only new input on a match. |
| `websocket` | Reuse the socket and send full input every time. |
| `sse` | Go directly to Pi’s built-in OpenAI Responses provider. |

WebSocket handshake and idle timeouts cannot exceed 2,147,483,647 ms. Larger values stop the request before it connects.

If `transport` is absent, Pi migrates the legacy setting `websockets: true` to `websocket` and `false` to `sse`. Direct SDK callers that omit `transport` get the built-in SSE provider.

## How it works

Pi manages models, API keys and `models.json`. Its built-in OpenAI Responses provider handles messages, tool calls and usage. Set the gateway `baseUrl` through `/v1` and the SDK resolves the Responses path. Use HTTPS/WSS on public networks. Pi or another extension controls reasoning effort and its history.

The [transport and recovery guide](docs/transport.md) covers handshake headers, proxies, incremental matching, retry conditions, error handling and how upload counts are measured.

## Limitations

- Only the `openai` provider with the `openai-responses` API uses this transport. Other providers, including `openai-codex`, stay unchanged. The gateway must accept requests generated by Pi and your other extensions.
- Without a session ID or with `cacheRetention: "none"`, each request opens a separate connection.
- The extension never replays a request after seeing text, nonempty reasoning, a message item or a tool call.

## Development

Pi loads [src/index.ts](src/index.ts) directly and supplies `pi-ai`. The only runtime dependency is `ws`. Verified with Pi 1.10.0 and Node.js 26.

Run from the repository root. The `check` script runs Biome, type checking and all tests, including installation verification. Format with `npx biome format --write packages/pi-openai-ws`.

```sh
npm run check -w packages/pi-openai-ws
```

Tests sit next to the source as `src/*.test.ts` and use a local mock gateway. The compaction integration test runs when a sibling [pi-codex-compaction](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-codex-compaction/README.md) package is present. The package test runs `npm install --omit=dev --omit=peer` in a temporary copy, then loads it through Pi and sends a WS request.

[Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Criogaid/pi-extensions/issues)

## License

[MIT](LICENSE) · Earendil Inc. · [Third-party notices](https://github.com/Criogaid/pi-extensions/blob/main/THIRD_PARTY_NOTICES.md)
