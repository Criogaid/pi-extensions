# Model catalogs and refresh behavior

English · [简体中文](catalogs.zh-CN.md)

[Back to the README](../README.md)

## Inheriting a catalog

Inheritance reads the session registry, including built-ins, providers in `models.json` and providers already registered by other extensions. Configured sources resolve recursively. Cycles are rejected. The source’s `modelOverrides` are included and Pi applies the target’s overrides last.

## Reading a remote catalog

A catalog URL may return a model array, `{ "models": [...] }` or OpenAI-style `{ "data": [...] }`. Only chat models sync. Entries marked `image` or `classifier` are skipped. `type: "model"` indicates a model object and `display_name` can supply its name.

Pi’s schemas validate remote metadata including thinking-level mappings, compatibility, sampling, input limits and prices. `src/pi/host.ts` handles Pi module compatibility and reuses its configuration preprocessing. Catalog fields such as `provider`, `baseUrl` and headers cannot redirect inference or replace credentials.

Discovery appends `/models` to OpenAI-compatible base URLs or `/v1/models` for `anthropic-messages`. Discovery uses the target provider’s authentication and headers. A standalone `catalogUrl` receives no inference credentials. Requests have a ten-second timeout and never follow redirects.

## Refreshing across sessions

Only chat catalogs and their refresh methods change. Pi still reads `models.json` with its comments, formatting, endpoints, credentials and `modelOverrides` intact. Non-chat models, inference operations, availability filters and authentication are unchanged. Pi controls automatic retries through its settings and error classification.

URL and discovered catalogs persist in `models-store.json` via Pi’s `refreshModels` and `publish`. Startup restores cached data before Pi’s online refresh. Offline mode makes no catalog requests. Inheritance uses the source cache and ignores stale target URL caches.

At startup, providers register in inheritance order. Successful registrations get an offline refresh. A provider that fails preparation retains its previous catalog and Pi reports the provider and reason as a startup extension error. Later startup events on the same registry reuse those registrations.

Interactive sessions refresh at startup and when opening `/model`. RPC uses Pi’s startup refresh. SDK clients bind extensions and call registry/runtime `refresh` as usual. Existing data appears immediately and updates asynchronously, so the picker can open before the network request finishes.
