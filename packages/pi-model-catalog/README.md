<div align="center">
  <h1>pi-model-catalog</h1>
  <p>
    <strong>Keep the model picker in <a href="https://github.com/earendil-works/pi">Pi</a> up to date.</strong><br />
    Load chat models from another provider, a catalog URL or a service endpoint and keep the last good catalog offline.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Automatic refresh** — Update the catalog at startup and when you open `/model`.
- **Shared catalogs** — Reuse one provider's model list across endpoints with separate overrides.
- **Offline access** — Keep the last successful catalog available if the next request fails.
- **Credential isolation** — Fetch a standalone catalog URL without sending inference credentials.

## Installation

Requires Pi 1.3 or later and Node.js 22.19 or later. On an older Pi the extension stops at load with an error stating this.

This plugin is not yet on npm. Install from source with Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-model-catalog
```

If you already have a checkout, start with `npm ci` at its root. Restart Pi after installation.

## Quick start

Start with an OpenAI-compatible provider in Pi’s `models.json` that supports `/models`. Save this as `~/.pi/agent/extensions/pi-model-catalog/config.json`, replacing `gateway` with your provider ID.

```json
{
  "providers": {
    "gateway": {}
  }
}
```

Run `/reload` and open `/model`. Pi shows the existing catalog first, then the chat models returned by the endpoint once the refresh completes.

## Usage

### Choose a catalog source

Each provider uses the first applicable source.

1. `inherit` takes another provider’s chat catalog after Pi applies its settings.
2. `catalogUrl` fetches a complete catalog URL.
3. Without either field, the extension discovers the model endpoint for the provider API.

If that source fails, Pi reports the refresh error and retains the existing catalog without trying lower-priority sources.

### Unknown models

For ID-only entries, metadata comes from a matching target or Pi model when available. Otherwise [UNKNOWN_MODEL_DEFAULTS](src/pi/catalog.ts) supplies a 128,000-token context window, 16,384 maximum output tokens, text only, reasoning off and zero cost. Zero indicates missing pricing data. Use Pi’s `modelOverrides` for other capabilities or limits.

## Configuration

Only providers listed in `providers` sync. The extension stays idle without a configuration file and supports user settings only.

| Scope | Path                                                  |
| ----- | ----------------------------------------------------- |
| User  | `~/.pi/agent/extensions/pi-model-catalog/config.json` |

If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. This example shows all three sources. Replace the sample IDs and URL and remove entries you do not need.

```json
{
  "providers": {
    "mirror": { "inherit": "upstream" },
    "catalog-service": { "catalogUrl": "https://catalog.example/models.json" },
    "discovered-service": {}
  }
}
```

| Option                      | Type   | Default  | Description                                           |
| --------------------------- | ------ | -------- | ----------------------------------------------------- |
| `providers`                 | object | Required | Map target provider IDs to their catalog sources.     |
| `providers.<id>.inherit`    | string | Unset    | Source provider ID. Takes priority over `catalogUrl`. |
| `providers.<id>.catalogUrl` | string | Unset    | Full HTTP(S) URL without a username or password.      |

Configure the target provider’s inference endpoint and API in Pi’s `models.json` as usual. Keep credentials in Pi. You can omit `models`. Restart Pi or run `/reload` after changes.

Upgrades automatically migrate `~/.pi/agent/model-catalog.json`. A valid new configuration takes precedence in the same scope. Automatic cleanup of the old settings happens only after verification.

## How it works

The extension connects to Pi’s model registry at session start to fetch and validate catalogs. Pi handles scheduling, authentication, cache publication and inference. The extension adds no model runtime, tools, commands or timers.

Discovery appends `/models` to OpenAI-compatible base URLs or `/v1/models` for `anthropic-messages`. Discovery uses the target provider’s authentication and headers. A standalone `catalogUrl` receives no inference credentials. Requests have a ten-second timeout and never follow redirects.

URL and discovered catalogs persist in `models-store.json` via Pi’s `refreshModels` and `publish`. Startup restores cached data before Pi’s online refresh. Offline mode makes no catalog requests. Closing or switching RPC sessions cancels the outgoing session’s background startup refresh. Inheritance uses the source cache and ignores stale target URL caches.

See [catalog formats, inheritance and refresh behavior](docs/catalogs.md).

## Limitations

- Pi 1.3 runs standalone `--list-models` before `session_start`, excluding this catalog. In-session `/model` and RPC model lists work normally.
- There is no periodic refresh. A catalog entry does not guarantee inference support at the target service.

## Development

Run from the repository root. Pi supplies `pi-ai`, `pi-coding-agent` and `typebox`. npm installs `proper-lockfile` for configuration migration.

```sh
npm run check -w packages/pi-model-catalog
```

Tests use temporary Pi settings, a local HTTP server and the real Pi SDK/CLI. They cover refresh, source priority, credential isolation, metadata validation, cache recovery, failure retention, overrides, non-chat operations and native retries without calling live remote chat models.

## License

[MIT](LICENSE)
