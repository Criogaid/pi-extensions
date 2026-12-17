# Remote compaction and persistent reasoning protocols

English · [简体中文](protocols.zh-CN.md)

[Back to usage](../README.md#usage)

Pi reads gateway and model declarations from the user’s `models.json`, normally at `~/.pi/agent/models.json`. If set, `PI_CODING_AGENT_DIR` replaces the agent directory. Merge the examples into your existing file and run `/reload`. Remote compaction and persistent reasoning have separate protocol settings.

## Custom gateways

By default, the extension tries V2 on `openai-responses` and `openai-codex-responses` when the model ID contains `gpt` (case-insensitive). It checks the ID independently of the display name. For other IDs, declare V2 support with `compat.remoteCompaction.protocol`. The gateway must also support the protocol.

Replace the example URL and model ID and set the `CUSTOM_CODEX_API_KEY` environment variable before starting Pi. This example sends compaction requests to `https://gateway.example.com/v1/responses`.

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

For a custom route, add `endpoint` inside `remoteCompaction` with a full URL. Its scheme, host and port must match the effective `baseUrl` after authentication. Use HTTP or HTTPS URLs without credentials, queries or fragments. Explicit declarations take precedence. An invalid protocol or endpoint prevents V2 even when the ID contains `gpt`.

## Transport and recovery

The npm release (0.6.0) sends V2 requests over SSE. In the workspace, V2 follows Pi’s `transport` setting on the default `openai-responses` endpoint. With `auto` or `websocket-cached`, a provider supporting WebSocket continuation can reuse the connection and send just the new input when the history prefix and request settings match. Explicit compaction endpoints and `openai-codex-responses` still use SSE.

For example, suppose you compact again a few turns after checkpoint A. If V2 stops retrying a temporary failure, the summary model receives only the new messages leaving the window. It cannot read the encrypted contents of A. The next request replays A, the extra text summary and recent messages in that order. If the extension cannot verify the history boundary, has no new messages to summarize or encounters a permanent error, compaction stops and preserves A.

After you disable V2 or select an unsupported model, the next text compaction cannot preserve encrypted history. The workspace version warns you before this happens. To recover the checkpoint, use `/tree` to return to a point before that compaction and select the original backend.

## Persistent reasoning (source only)

When you run `/persistent` with `gpt-6.3-astra` on `openai-responses`, the extension selects a protocol from the model’s `baseUrl`. Switching between SSE and WebSocket preserves the mode and its history.

| URL | Protocol | Clock and deadline |
| --- | --- | --- |
| Same origin as `https://api.openai.com`, including `/v1` | [Public Responses API](https://developers.openai.com/api/docs/guides/persistent-reasoning) | The server provides the clock and manages the deadline. |
| Other origins | Codex | The extension sends `disabled` as the active reasoning effort and provides local `clock.curr_time` and interruptible `clock.sleep` tools. |

With Codex, the first model request after each 12-hour interval on the same task refreshes the 24-hour budget. Long runs can cost more.

Both local tools stay `model-only` and unavailable to CodeMode. Pi hides their ordinary declarations from history. Successful `tool_execution_end` events include `result.structuredContent` matching each tool’s `outputSchema`.

- `clock.curr_time` shows the model text such as `It is 2026-12-17 09:15:49 UTC.` The event’s `utc` is the same instant as an ISO 8601 string with milliseconds, for example `2026-12-17T09:15:49.123Z`.
- `clock.sleep` accepts an integer `duration_ms` from 1 to 43,200,000. The model sees elapsed seconds and either `Sleep completed.` or `Sleep interrupted by new input.` The event reports measured `elapsedMs` (number) and `interrupted` (boolean). Steering interrupts the wait. Queued follow-ups wait for the task to finish. Cancelling the session aborts the call.

For a gateway that supports the public protocol, merge this snippet into its provider entry. You can also set `compat.persistentReasoning.protocol` directly on a model. Both methods let you override the default or enable another `openai-responses` model ID.

```json
{
  "modelOverrides": {
    "gpt-6.3-astra": { "compat": { "persistentReasoning": { "protocol": "responses" } } }
  }
}
```

Only `"responses"` and `"codex"` are valid. An invalid declaration prevents activation.
