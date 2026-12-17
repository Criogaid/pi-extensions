# Changelog

## [0.2.0] - 2026-12-15

### Fixed

- After a disconnect, the extension first tries a fresh WebSocket connection with the full input. If the server reports that the 60-minute connection limit has been reached before output begins, the extension can reconnect up to twice. Expiration does not count as a failure.
- Requests can still recover after receiving only lifecycle events, metadata, or empty reasoning. Retries stop as soon as the extension receives text, nonempty reasoning, a message item, or a tool call.
- HTTP SSE fallback now tracks cooldowns separately for each session and connection identity. The extension automatically retries WebSocket after the cooldown expires. A successful request over WebSocket resets the cooldown duration.
- Incremental requests still work when Pi lowers the output limit or a compaction request omits `max_output_tokens`. When a gateway sends output items only in the stream, the extension checks them against the conversation history in `output_index` order.
- Disconnects after the last allowed send now count toward the limit of three consecutive interruptions. At that limit, the extension pauses WebSocket use.
- Cache warming now follows the main conversation's cooldown. It uses HTTP SSE during the cooldown and a separate WebSocket connection otherwise, leaving the conversation's continuation and recovery state intact.
- Pi now formats API errors for both WebSocket and direct SSE requests, preserving the error code and status from `response.failed`. Observer callbacks still receive raw WebSocket error frames.
- HTTP fallback now follows Pi's timeout and retry policies within the remaining send budget. It handles 429 quota errors, network failures, and response header timeouts the same way as direct SSE requests.
- On Node.js versions that support `Agent.proxyEnv`, WebSocket handshakes now respect the Pi process's HTTP and HTTPS proxy settings and exclusions. Changing proxy settings selects a separate connection.

### Changed

- The extension now handles only transport. It sends the Responses request body produced by Pi and other extensions. Pi or another extension controls reasoning effort and updates to its history.
- WebSocket handshakes now use the authentication and session headers prepared by the SDK. HTTP fallback uses the SDK's URL, headers, and full request body, adding turn state when needed.
- Pi now loads the TypeScript entry point directly. Removed the prebuilt bundle and build step. `ws` is the only runtime dependency.
- `/ws` now shows the reconnect count, whether WebSocket is enabled, and how many seconds remain in the cooldown.
