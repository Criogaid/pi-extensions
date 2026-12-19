<div align="center">
  <h1>pi-codex-compaction</h1>
  <p>
    <strong>Keep recent work in view when you compact long conversations in <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Use your chat model for Codex remote compaction and choose a separate model for text summaries.
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/v/@criogaid/pi-codex-compaction" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Remote compaction** — Save older messages as an encrypted checkpoint by default on models that support Codex Remote Compaction V2.
- **Recovery** — Keep a compatible checkpoint during a temporary failure and summarize only the new messages leaving the context window.
- **Summary model** — Choose a model and thinking level for text summaries without changing your chat settings.
- **Reasoning effort updates** — Optionally record changes in thinking level in the history sent with chat and V2 requests.

## Installation

```sh
pi install npm:@criogaid/pi-codex-compaction
```

The npm release (0.6.0) requires Pi 1.5.0 or later. Install the current workspace from source for `/persistent` or incremental V2 requests over WebSocket. Neither feature is in 0.6.0.

<details>
<summary>Install from source</summary>

Use Node.js 24 and npm 11. The extension itself runs on Node.js 22.19 or later.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-codex-compaction
```

</details>

## Quick start

After a few turns with a V2-capable model, run `/compact`. On success, Pi shows `Codex Remote Compaction V2 completed for` followed by the provider and model ID. Continue the conversation from your recent messages. Pi also calls the extension for automatic compaction and context overflow recovery.

## Usage

### Choose a summary model

Run `/codex-compaction`, open `Summary model`, search for a model and choose its thinking level. For example, selecting `gpt-6.1-sol` and `high` applies those settings only to text summaries. Your chat model still handles V2. Select `Use the chat model` to restore the default.

To always use text summaries, turn off `Remote Compaction V2`. Instructions such as `/compact Keep unfinished tasks` apply only to text summaries. V2 ignores them.

### Enable persistent reasoning (source only)

With `gpt-6.3-astra` on `openai-responses`, run `/persistent`. The footer shows `Persistent` and a countdown once a deadline is available. Run the command again to return to Pi’s current thinking level. Switching models or reloading Pi turns the mode off. Long runs can cost more.

With the Codex protocol, only the model can call the local clock tools. Pi execution events also report UTC for `clock.curr_time` and elapsed milliseconds and interruption status for `clock.sleep`. CodeMode scripts cannot call either tool.

The [protocol guide](docs/protocols.md) explains the clocks, time budgets and protocol overrides for other models and gateways.

## Configuration

The menu and completion notices keep model names on one line and remove terminal controls. Requests and saved settings still use the original model IDs. If two models share a display label, set `summaryModel` in the configuration file instead of selecting that label over RPC.

Configuration is optional. The `/codex-compaction` menu saves changes immediately. For manual edits, use provider and model IDs already configured in Pi, then run `/reload` to refresh chat settings.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/extensions/pi-codex-compaction/config.json` |

If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Use UTF-8 JSON up to 16 KiB.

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

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `version` | integer | `2` | Required for a nonempty configuration. |
| `remoteCompaction.enabled` | boolean | `true` | `Remote Compaction V2` (`On`) tries remote compaction first. |
| `reasoningEffortUpdates.enabled` | boolean | `false` | `Codex reasoning effort updates` (`Off`) controls thinking level updates for both chat and V2. |
| `summaryModel` | object | Omitted (`Chat model`) | `Summary model` applies only to text summaries. Supply all three strings together, `provider`, `model` and `thinkingLevel`. |

Version 1 files still work. The next menu save migrates an enabled `fallback` model to `summaryModel` and discards a disabled selection. Remove the retired `@criogaid/pi-codex-reasoning-effort` extension before enabling reasoning effort updates in the menu.

## How it works

| When | Result |
| --- | --- |
| V2 succeeds | Pi saves an encrypted checkpoint and keeps recent messages. |
| V2 is off, unsupported, or fails before the first checkpoint | Pi writes a text summary. |
| V2 stops retrying a confirmed temporary failure with a compatible checkpoint | Pi keeps the checkpoint and adds a text summary of only the new messages leaving the window. |

If recovery would lose the checkpoint or the selected summary model fails, compaction stops and the existing history stays intact.

## Limitations

- Replaying an encrypted checkpoint requires the same provider, API, base URL and endpoint. Turning off V2 preserves replay until the next text compaction, which drops the encrypted history.
- By default, V2 requires `openai-responses` or `openai-codex-responses` and a model ID containing `gpt` (case-insensitive). See [custom gateways](docs/protocols.md#custom-gateways) for other IDs and routes.
- If another extension hides a tool without changing the tool list Pi reports, V2 may reuse its earlier declaration.

## Development

Run from the repository root after the source installation. `check` includes type checking and tests. Use `pack:check` to check package contents and entry point loading separately.

```sh
npm run typecheck -w packages/pi-codex-compaction
npm test -w packages/pi-codex-compaction
npm run pack:check -w packages/pi-codex-compaction
npm run check -w packages/pi-codex-compaction
```

[Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Criogaid/pi-extensions/issues)

## License

[MIT](LICENSE) · Narumi and Anthony · [Third-party notices](https://github.com/Criogaid/pi-extensions/blob/main/THIRD_PARTY_NOTICES.md)
