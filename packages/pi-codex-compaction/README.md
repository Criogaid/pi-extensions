<div align="center">
  <h1>@criogaid/pi-codex-compaction</h1>
  <p>
    <strong>Codex Remote Compaction V2 for <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Use your chat model for remote compaction and choose a separate model for text summaries.
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/v/@criogaid/pi-codex-compaction" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/npm/l/@criogaid/pi-codex-compaction" alt="license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Installation

```sh
pi install npm:@criogaid/pi-codex-compaction
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-codex-compaction
```

## Quick start

Requires Pi 1.5.0 or later. Run `/compact` or let Pi compact automatically. V2 is on by default.

## How it works

| When | What happens |
| --- | --- |
| V2 succeeds | Pi saves an encrypted checkpoint and keeps recent messages. |
| V2 is off, unsupported, or fails before the first checkpoint | Pi writes a text summary. |
| V2 hits a temporary error with a compatible checkpoint | Pi keeps the checkpoint and summarizes only the new messages leaving the context window. |

If recovery would lose a checkpoint or the selected summary model fails, compaction stops. Your chat model and thinking level stay the same.

## Configuration

Open `/codex-compaction` to change these settings.

| Setting | Default | Effect |
| --- | --- | --- |
| `Remote Compaction V2` | On | Try V2 before text summarization. |
| `Codex reasoning effort updates` | Off | Send changes in reasoning effort as history items for chat and V2. |
| `Summary model` | Chat model | Choose a model and thinking level for text summaries only. |

If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent` below. The menu saves to `~/.pi/agent/extensions/pi-codex-compaction/config.json`. For manual edits, use Pi's provider and model IDs and run `/reload` to refresh chat settings. Omit `summaryModel` to use the chat model.

```json
{
  "version": 2,
  "remoteCompaction": { "enabled": true },
  "reasoningEffortUpdates": { "enabled": false },
  "summaryModel": {
    "provider": "openai-codex",
    "model": "gpt-6.1-sol",
    "thinkingLevel": "high"
  }
}
```

## Persistent mode

On `gpt-6.3-astra` with `openai-responses`, run `/persistent` to toggle persistent reasoning for this session. The footer shows `Persistent` and the time remaining. Switching models or reloading Pi turns it off.

When you turn it on, the extension selects the protocol from the model's `baseUrl`. Switching between SSE and WebSocket keeps the mode and its history.

- The `https://api.openai.com` origin (including `/v1`) uses the [public Responses API](https://developers.openai.com/api/docs/guides/persistent-reasoning). The server provides the clock and manages the deadline.
- Other origins use Codex. The extension sends `disabled` as the active reasoning effort and provides local `clock.curr_time` and `clock.sleep` tools. The 24-hour budget renews on the first request after each 12-hour interval in the same task. Long runs can cost more.

To override the default or enable another `openai-responses` model ID in Pi's `models.json`, set `compat.persistentReasoning.protocol` to `"responses"` or `"codex"` on the model or its `modelOverrides` entry. An invalid declaration prevents activation. For example, a gateway that supports the public protocol can use this entry under its provider.

```json
{
  "modelOverrides": {
    "gpt-6.3-astra": { "compat": { "persistentReasoning": { "protocol": "responses" } } }
  }
}
```

## Custom gateways

By default, the extension tries V2 on `openai-responses` and `openai-codex-responses` when the model ID contains `gpt` (case-insensitive). To enable V2 for a different model ID, declare support in Pi's `models.json`.

```json
{
  "providers": {
    "custom-codex": {
      "baseUrl": "https://gateway.example.com/v1",
      "api": "openai-responses",
      "apiKey": "$CUSTOM_CODEX_API_KEY",
      "models": [
        { "id": "custom-model", "compat": { "remoteCompaction": { "protocol": "v2" } } }
      ]
    }
  }
}
```

For a custom route, set `remoteCompaction.endpoint` to a URL on the same origin as `baseUrl`.

## Limits

- Encrypted checkpoints require the same provider, API and endpoint. Turning V2 off keeps the checkpoint until the next text compaction, which drops its encrypted history.
- On the default `openai-responses` endpoint, V2 follows Pi's transport setting. With `auto` or `websocket-cached`, a WebSocket-capable provider can send just the new input when the prefix and request settings match. Custom compaction endpoints and `openai-codex-responses` use SSE.
- If another extension hides a tool without changing the tool list Pi reports, V2 may reuse its earlier declaration.
- Custom instructions after `/compact` apply only to text summaries.
- The standalone `@criogaid/pi-codex-reasoning-effort` extension is retired. Remove it and enable reasoning effort updates through `/codex-compaction`.

## Development

In the package directory run `npm run typecheck`, `npm test`, `npm run pack:check`.

## License

[MIT](LICENSE)
