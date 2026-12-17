# @criogaid/pi-model-catalog

English · [简体中文](README.zh-CN.md)

A chat model catalog for Pi. Catalogs refresh at startup and when you open the model picker. Network failures leave the cache usable, and offline startup restores the last successful catalog. No sync command or manual model list in `models.json` is needed.

At session start the extension connects to Pi’s model registry. It fetches and validates catalogs. Pi handles refresh timing, authentication, cache publication and inference requests. The extension adds no separate model runtime, tools, commands or timers.

## Installation

Once published on npm, install with the following command. Until then, use the local installation below.

```sh
pi install npm:@criogaid/pi-model-catalog
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-model-catalog
```

Requires Node.js 22.19+ and Pi 1.3+. Pi supplies `pi-ai`, `pi-coding-agent` and `typebox`. There are no additional production dependencies.

## Configuration and usage

Use `~/.pi/agent/extensions/pi-model-catalog/config.json` for user settings. If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Only user settings are supported. Put the settings directly in the root JSON object.

Upgrades automatically migrate `~/.pi/agent/model-catalog.json`. A valid new configuration takes precedence in the same scope. Automatic cleanup of the old settings happens only after verification.

Only listed providers sync. Without configuration the extension does nothing.

```json
{
  "providers": {
    "mirror": { "inherit": "upstream" },
    "catalog-service": { "catalogUrl": "https://catalog.example/models.json" },
    "discovered-service": {}
  }
}
```

Configure the target provider’s inference endpoint and API in Pi’s `models.json` as usual. Keep credentials in Pi. You can omit `models`. Restart Pi or run `/reload` after changes.

## Catalog sources

Each provider uses the first applicable source.

1. `inherit` takes another provider’s chat catalog after Pi applies its settings.
2. `catalogUrl` fetches a complete catalog URL.
3. Without either field, the extension discovers the model endpoint for the provider API.

If that source fails, Pi reports the refresh error and retains the existing catalog without trying lower-priority sources.

Inheritance reads the session registry, including built-ins, providers in `models.json` and providers already registered by other extensions. Configured sources resolve recursively. Cycles are rejected. The source’s `modelOverrides` are included and Pi applies the target’s overrides last.

A catalog URL may return a model array, `{ "models": [...] }` or OpenAI-style `{ "data": [...] }`. Only chat models sync. Entries marked `image` or `classifier` are skipped. `type: "model"` indicates a model object and `display_name` can supply its name.

Pi’s schemas validate remote metadata including thinking-level mappings, compatibility, sampling, input limits and prices. `src/host.ts` handles Pi module compatibility and reuses its configuration preprocessing. Catalog fields such as `provider`, `baseUrl` and headers cannot redirect inference or replace credentials.

Discovery appends `/models` to OpenAI-compatible base URLs or `/v1/models` for `anthropic-messages`. Discovery uses the target provider’s authentication and headers. A standalone `catalogUrl` receives no inference credentials. Requests have a ten-second timeout and never follow redirects.

## Pi settings and caching

Only chat catalogs and their refresh methods change. Pi still reads `models.json` with its comments, formatting, endpoints, credentials and `modelOverrides` intact. Non-chat models, inference operations, availability filters and authentication are unchanged. Pi controls automatic retries through its settings and error classification.

URL and discovered catalogs persist in `models-store.json` via Pi’s `refreshModels` and `publish`. Startup restores cached data before Pi’s online refresh. Offline mode makes no catalog requests. Inheritance uses the source cache and ignores stale target URL caches.

At startup, providers register in inheritance order. Successful registrations get an offline refresh. A provider that fails preparation retains its previous catalog and Pi reports the provider and reason as a startup extension error. Later startup events on the same registry reuse those registrations.

Interactive sessions refresh at startup and when opening `/model`. RPC uses Pi’s startup refresh. SDK clients bind extensions and call registry/runtime `refresh` as usual. Existing data appears immediately and updates asynchronously, so the picker can open before the network request finishes.

Pi 1.3 runs standalone `--list-models` before `session_start`, excluding this catalog. In-session `/model` and RPC model lists work normally.

There is no periodic refresh. A catalog entry does not guarantee inference support at the target service.

## Unknown models

For ID-only entries, metadata comes from a matching target or Pi model when available. Otherwise [UNKNOWN_MODEL_DEFAULTS](src/catalog.ts) supplies a 128,000-token context window, 16,384 maximum output tokens, text only, reasoning off and zero cost. Zero indicates missing pricing data. Use Pi’s `modelOverrides` for other capabilities or limits.

## Development

```sh
# Run in the package directory
npm run check
```

Tests use temporary Pi settings, a local HTTP server and the real Pi SDK/CLI. They cover refresh, source priority, credential isolation, metadata validation, cache recovery, failure retention, overrides, non-chat operations and native retries without calling live remote chat models.
