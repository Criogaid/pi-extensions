# pi-codex-compaction

## 0.7.0

### Minor Changes

- 3b19a80: Add persistent reasoning and update V2 transport, retries and reasoning effort handling.
  
  - Add `/persistent` to toggle persistent reasoning in a session for `gpt-6.3-astra`, or another model that declares `compat.persistentReasoning`, on `openai-responses`. Pi's footer shows the mode and remaining time in place of the thinking level. Turning it off restores Pi's thinking level.
  - Models on the `https://api.openai.com` origin use the Responses protocol with a server-managed deadline. Other URLs use the Codex protocol. `compat.persistentReasoning.protocol` (`"responses"` or `"codex"`) in `models.json` overrides the choice.
  - The Codex protocol adds UTC time reminders and local `clock.curr_time` and interruptible `clock.sleep` tools. Each task has a 24-hour budget, renewed on the first request after 12 hours.
  - Persistent mode turns off with a notice when text compaction or a branch switch drops the task's deadline, or when the model or provider changes. Switching between SSE and WebSocket keeps it.
  - On `openai-responses` without a custom compaction endpoint, V2 uses Pi's transport, including WebSocket. Other routes use SSE.
  - V2 requests, and regular requests on a custom transport while V2 is on, omit the echoed tool list, usage attribution, delta sequence numbers and initial reasoning ciphertext. Same-name headers in model or authentication settings take precedence.
  - V2 requests omit `max_output_tokens`.
  - V2 omits the `json_schema` text format for GPT-5, GPT-5.1, GPT-5.2 (except GPT-5.2-Codex) and GPT-5.4-Nano.
  - Manual compaction, and overflow recovery that retries the current request, use `retry.provider.maxRetries`. Other automatic compactions retry at most twice. The default is 2.
  - On `openai-codex-responses`, V2 retries a timeout while waiting for response headers.
  - Reasoning effort rewriting keeps each context window's initial effort for regular requests, V2 retries and checkpoint replay, and does not resend an effort update already in history.
  - Toggling persistent mode or loading tools keeps the request prefix unchanged.
  - When V2 is off or unavailable, warn before text compaction drops encrypted history from a V2 checkpoint.
  - V2 keeps user items it cannot match to Pi messages out of the checkpoint plaintext.
  - Reject settings with an invalid `version` even when no other field is set.
  - Load faster by importing `.ts` source files directly.

### Patch Changes

- 0c93a70: Treat the Arabic letter mark (U+061C) like the other bidirectional control characters in displayed text.
- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- f7085bf: Filter terminal controls from model labels, compaction messages and diagnostics, including replayed session entries. If multiple models have the same display label, RPC selection no longer silently saves the first one.
- 450f444: When a failed remote compaction cannot use layered recovery, the error now includes why the remote request failed.
- 4859d4e: The plugin moves into the pi-extensions workspace and still installs independently. Documentation is available in English and Simplified Chinese.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.
- 010d615: Clock execution events include structured results: `utc` from `clock.curr_time`, and `elapsedMs` and `interrupted` from `clock.sleep`. Model-only exposure and text are unchanged.

## 0.6.0

### Breaking Changes

- Raised the minimum supported Pi version to 1.5.0.

### Added

- Added `Codex reasoning effort updates` to the `/codex-compaction` menu. The setting (`reasoningEffortUpdates.enabled`) is off by default. When enabled, the extension follows Codex rules to rewrite request-level reasoning effort and reasoning effort updates after checkpoint replay for regular requests and before sending each V2 request or retry. Both request types share the setting, and the first request waits for initialization. Changes saved in the menu take effect immediately. Compactions already in progress keep the value they started with. If the initial read fails, the setting defaults to off and sessions with a UI display a warning.
- Added layered recovery for confirmed transient V2 failures when a compatible checkpoint exists. It preserves encrypted history and summarizes only the content newly removed from the context window as text. Layered recovery also applies when the wait exceeds the limit, a capacity error lacks a retry hint, or the retry budget runs out. If layering is unsafe, compaction is canceled and existing history is preserved. This includes cases where no new messages after the checkpoint are both visible to the model and eligible for summarization.
- Added support for Codex 0.172.0 sticky routing via `x-codex-turn-state`. Each turn locks in the token from the first successful HTTP response headers, excluding Pi cache warmup requests. Subsequent requests, retries, and automatic compactions in that turn send the token back. The token is cleared on `agent_settled` and when switching models or sessions. Manual `/compact` uses a separate token. For `openai-codex-responses` models, regular requests send the token back only when the transport is set to `sse`.
- V2 now follows Codex 0.172.0 foreground retry rules when reading server retry hints. It recognizes `Retry-After` values in seconds or HTTP date format and known in-stream rate limit codes. Hints in milliseconds from Pi take precedence. Ordinary 429 responses and explicit capacity errors require a valid hint for a retry. A `response.incomplete` event with reason `content_filter` can trigger a retry with backoff.

### Changed

- Upgraded the configuration file to version 2. Setting `summaryModel` selects a separate summary model. Omitting it uses the current chat model. Removed the separate toggle. Version 1 files remain readable. The next save discards any previously selected model whose toggle was off.
- The `/codex-compaction` menu now has three entries, `Remote Compaction V2`, `Codex reasoning effort updates`, and `Summary model`. The model list starts with `Use the chat model` and supports paging with `PageUp`/`PageDown`. Non-editing keystrokes no longer reset the selection.
- Replaying a layered checkpoint now wraps the text summary in Pi’s native `<summary>` format. Stored fields are unchanged. After V2 is disabled or the user switches to a model without V2 support, text compaction continues to include the previous layer’s plaintext summary.
- The fallback notice now says `Pi compaction` when no separate summary model is configured. The extension reads and validates the separate summary model only when generating a text summary. It reports failures of that model separately from notices that layered compaction has stopped.
- For virtual models, Pi now sets the text summary output limit based on the model it actually routes the request to.
- After V2 or layered recovery succeeds, the extension rechecks the current branch and the messages visible to the model. Switching branches, adding a compaction entry, or changing model-visible messages (including `!` commands added to context) cancels compaction and preserves the current history. Switching models alone or running a `!!` command still allows the result to be saved.
- Reloading the extension or switching sessions cancels previous compactions that have yet to hand their results to Pi. This includes hooks that start running after the previous instance shuts down.
- V2 now estimates encrypted compaction entries at one token per 12 bytes of ciphertext, rounded up, when trimming trailing tool output. This matches Codex 0.172.0.
- Size hints are now grouped only with user messages, function tool outputs, and custom tool outputs. A standalone hint stops V2 from trimming tool outputs further back in the history, matching Codex 0.172.0.
- V2 now counts only base instructions and history when estimating how much tool output to trim. It sends trailing request-level items unchanged. When reusing a snapshot prefix, V2 separates these items at the end of the conversation. Without a snapshot prefix, it recognizes the request-level reasoning effort update Pi appends at the end.
- V2 now matches session messages to the snapshot in order. If a system update follows the snapshot, Pi reserializes the full input, system instructions, and tool declarations. If request settings still match, V2 continues to reuse fields such as the cache key, service tier, and reasoning parameters.
- V2 reuses a forced prompt only if the most recent regular request explicitly set and used it (including an empty string) and the history prefix still matches. Pi reserializes the request when the user returns to an earlier point in the session tree or a `context` handler removes the compaction summary.
- If a regular request could not replay a checkpoint, V2 rebuilds the input from Pi’s session history and reuses independent fields recorded in the snapshot, such as the cache key and TTL. If replay throws an error, V2 uses the context and independent fields verified for the current turn.
- Changes to the version marked as read in the extension changelog no longer invalidate request snapshots.
- Cache warmups dispatched after the extension handles the assistant’s `message_end` and before the next `context` begins now preserve the published snapshot.
- V2 must receive a compaction item before the completion event. Items received afterward cannot produce a checkpoint. The first successful completion event recognized by the API in use determines the result. Later frames no longer affect usage, retries, or text fallback. Only Codex Responses treats `response.done` with status `completed` as a completion event.
- Processing of successful V2 responses now stops at the first valid completion event regardless of content type.
- Permanent error codes `usage_limit_reached`, `usage_not_included`, `api_key_spend_limit_exceeded`, and `organization_usage_limit_exceeded` block retries even for HTTP statuses on the retry allowlist and prevent layered recovery. Permanent usage or quota error types in HTTP 429 response bodies prevent retries, including when `"code": null`.
- Invalid error field types in `response.failed` now count as protocol errors and preserve the previous checkpoint. Unknown `response.failed` codes no longer qualify as transient failures.
- Model-switch incompatibility notices are now tracked per checkpoint. A new checkpoint triggers a fresh notice.
- V2 rejects endpoints containing `?` or `#`, even if the query or fragment is empty. Existing checkpoints with such endpoints are no longer replayed.

### Fixed

- Fixed a bug that prevented V2 compaction requests from being sent when a regular request’s `input` array contained empty slots.
- Fixed a bug that merged incremental system prompt or tool declaration updates into the start of the request after compaction, preventing subsequent requests from reusing the cached prefix.
- Fixed a race where an earlier compaction could overwrite or clear the state of a later compaction in the same session.
- Fixed a bug where segmented text compaction handled by the extension kept sending requests after the first segment’s summary was aborted, including during retry backoff.
- Fixed a bug that replayed encrypted history even when edits saved by another extension caused retained messages to diverge from the checkpoint.
- Fixed a bug that replayed encrypted history even when request messages could not be uniquely matched to the original messages covered by the checkpoint.
- If recording a regular request snapshot fails, the extension now warns the user and clears the live snapshot without affecting the current checkpoint replay result or masking the original error.
- Fixed a bug that cleared previously received compaction items when V2 received `response.created`.
- If an HTTP error body stream breaks, the extension retains the status, retry hints, and any fully parseable permanent error codes already received. A complete `[DONE]` at the end of the stream prevents retries even without a trailing blank line.
- Fixed a bug where empty `data:` frames skipped by Codex Responses prevented subsequent qualifying errors from triggering retries or layered recovery.
- Retry hint headers and rate limit messages now use ASCII whitespace rules. Pauses between clock readings no longer shorten HTTP date waits. Very large retry hints in seconds now use the same range on all platforms.
- Aborting V2 compaction now releases the response reader lock immediately without waiting for cancellation of the underlying response to finish.

## 0.5.2

- Fixed a remote compaction failure introduced when Pi 1.3 began sending reasoning effort as a `configuration_update` input item. The server returned 400 `Consecutive 'configuration_update' items are not allowed`, triggering fallback to Pi compaction. When reusing a regular request prefix, the extension now replaces request-level items appended after the conversation with the corresponding items Pi generated for the current compaction request. The combined input matches Pi’s full serialization and preserves the cached prefix when the content is identical. This also covers similar request-level items Pi may add in the future. If the two requests have different trailing structures, the extension uses Pi’s full serialization to avoid sending a potentially invalid combination.

## 0.5.1

- Request snapshots now track the persisted source history independently. This fixes the loss of the regular request prefix when earlier `context` hooks reorder, filter, rewrite, or insert messages. The fix works without plugin-specific handling or changes to load order. Retained messages are still validated against existing checkpoints.
- The extension rechecks the source history, session, model, and backend before request preparation and provider retries. It rejects snapshots that became stale during construction. If temporary messages projected into the request are later persisted, the extension rebuilds the request to avoid sending them twice. Legitimate repeated messages in the history remain intact.
- Checkpoint replay is now independent of extension load order. The extension performs checkpoint substitution after all `context` handlers run, so other extensions always see native Pi messages. If another extension rewrites or removes retained messages or inserts temporary content between them, the extension uses message provenance to substitute the encrypted history exactly once. It no longer skips replay or sends the recovery prompt to the model in these cases. Replay is skipped only if the compaction summary is removed or message provenance is ambiguous. Content that later request hooks add or merge on either side of private markers is preserved. Users of extensions that rewrite retained messages and previously loaded after this extension may see a one-time cache miss after upgrading.

## 0.5.0

- Regular checkpoint replay and recompaction now respect the current image reading setting and filter out retained original images when it is off.
- V2 preserves tool declarations and historical tool-loading records. When a snapshot qualifies for reuse, V2 reuses the regular request’s full serialized prefix, including the projected context for tools hidden mid-conversation and history rewritten by provider hooks. It then appends new content to avoid breaking the cache by regenerating the old prefix.
- Fixed a bug where a temporary prompt for the current turn invalidated the request snapshot after the turn ended. Actual changes to the prompt, tools, reasoning effort, or non-UI settings still prevent reuse.
- Compaction immediately after a UI theme change now reuses the regular request’s tool declarations and history prefix, keeping hidden tool declarations from reappearing.
- Manual compaction and automatic compaction before the next turn no longer discard the request snapshot when Pi restores the base system prompt at the end of a turn. When extensions adjust the system prompt per turn, compaction still reuses the regular request’s full prefix and cache parameters. Other input changes still invalidate the snapshot.
- Compaction continues to reuse request snapshots after changes to Pi’s UI-only settings, including thinking block visibility, terminal images, editor margins, full-screen mode, and Markdown rendering.
- Added reuse of `parallel_tool_calls`, all `text` output settings, and the cache mode and TTL in `prompt_cache_options`. Warmup operations and diagnostic response IDs are excluded. Requests with server-side conversation references retain the full locally reconstructed history without copying those references. Added regression tests for repeated checkpoints, preservation of hidden context, and request consistency across retries.
- Added support for successful `response.done` events from the Codex provider. Failed and incomplete responses are still rejected.
- A cross-process file lock now protects configuration version checks and atomic replacement, preventing multiple Pi processes from silently overwriting each other’s changes when saving from the same old version.
- Added regression tests covering these paths in real Pi sessions, with providers, and across processes. Documented the comparison with the Codex V2 source code.
- V2 retries now cover the entire SSE request and response collection. The number of additional attempts is the lesser of Pi’s provider retry setting and 2. Internal provider retries are disabled to prevent nested retries from multiplying attempts. Retries require clear evidence of a transient HTTP, network, or stream error. Permanent errors, protocol validation failures, and cancellations never trigger retries. Each attempt keeps the request content and backend unchanged, reauthenticates, and verifies session ownership.
- Before V2 compaction, the extension trims trailing tool output to fit the context window of the model Pi actually prepares the request for. Native text fallback, regular requests, and model switching are unchanged. The provider and fetch continue to handle HTTP redirects.
- Switching models during compaction still saves the result generated by the original model. If the current backend cannot replay the new checkpoint, the extension displays a notice once per checkpoint after installing it. Switching chat models also leaves configured text fallback running. Changing sessions or explicitly canceling still discards the result.
- Added regression tests for full-request retries and compatibility, covering text fallback with existing checkpoints, continuing requests across backends, regular model routing, and passive model switches.
- Updated development and test dependencies to Pi 1.0.4. The full test suite passed. The minimum supported Pi version remains 0.99.1.

## 0.4.1

- V2 model detection now gives explicit `compat.remoteCompaction` settings precedence. Without that setting, the extension tries V2 for `openai-responses` or `openai-codex-responses` models whose IDs contain `gpt` (case-insensitive), regardless of provider or endpoint. Unconfigured GPT models using other APIs go directly to Pi’s native compaction without a failure warning. Invalid settings do not fall back to name matching. Checkpoints can now store and restore custom API identifiers while continuing to verify backend identity.

## 0.4.0

- Updated the compacted history recovery prompt to explicitly name the current package, `@criogaid/pi-codex-compaction`. Exact matching of legacy session summaries and protection against message edits remain in place. Session files require no migration.

- When the session, model, history, tools, and settings match, compaction requests reuse system instructions, tool declarations, cache identifiers, reasoning options, service tier, and other settings observed in regular requests. Pi still generates and sends the requests. Previous response IDs, output limits, and transport toggles are excluded.

- Rewrote the README to explain that V2 is enabled by default, failures fall back to Pi’s native compaction, and a separate summary model handles only native compaction. Added a flowchart, examples, and badges.

## 0.3.0

- Renamed the npm package to `@criogaid/pi-codex-compaction`. Added a tag-triggered release workflow that publishes with provenance after version verification, type checks, tests, and package checks pass. Existing configuration paths and session formats are unchanged.
- Requires Pi 0.99.1 or later. Remote compaction inherits the current session’s reasoning effort, session ID, cache settings, and retry settings. It also preserves the provider’s authentication environment and request header overrides.
- The extension reuses the regular request’s projected context and effective system prompt until the session, model, backend, or history prefix changes. Checkpoints can still be replayed after switching models on the same backend.
- The extension follows Codex defaults to select retained history and estimate the context budget for UTF-8 text and images. It trims trailing tool output that exceeds the available context before sending the request.
- Added the `/codex-compaction` menu, a global V2 toggle, and fallback model settings. The toggle stores an explicit boolean and preserves the selected model when switched off. When V2 is off or fails, Pi generates a native summary according to the configuration. Each compaction uses the settings in effect when it starts. If an enabled fallback model fails, compaction is canceled.
- Named the text summary settings `Use separate summary model` and `Summary model and thinking level`. Pi’s native settings description area explains how they interact with V2. RPC displays the same conditions for text compaction. Configuration fields and compaction behavior are unchanged.
- Rewrote the README and V2 toggle description to explain compaction behavior and limitations in terms of chat history, text summaries, and model services.
- Invalid fallback settings no longer prevent users from opening the menu, toggling V2, or selecting a new model. Toggling V2 preserves invalid settings as written and saves valid settings in canonical form. Validation errors include the file path.
- V2 always uses SSE so existing WebSocket connections cannot interfere with the compaction feature header. Regular chat and text fallback still use Pi’s transport settings.
- The advertised limits of virtual fallback models no longer reduce the summary budget in advance. The model Pi routes the request to determines the output limit.
- New checkpoints sort object keys by UTF-16 code unit to make fingerprints independent of the system locale. Legacy fingerprints are converted in memory only after exact verification on the branch where they were created. Compatibility with checkpoint version 1 and protection against message edits are preserved.
- When the current model lacks V2 support, regular requests skip message fingerprinting and context snapshot creation.
- Moved source files to `src/` and tests to `tests/`. Dependencies are installed using the npm lockfile. Removed standalone migration notes, the design archive, and the Changesets workflow. Packaging and Pi entry point loading checks are now part of the test suite.

## 0.2.2

### Patch Changes

- f8a5343: Streamlined and rewrote the user documentation on installation, usage, configuration, and limitations.

## 0.2.1

### Patch Changes

- 74df898: Update package repository metadata after renaming the monorepo to pi-extensions.

## 0.2.0

### Minor Changes

- 9b9fc40: Added provider-aware Codex Remote Compaction V2 with strict validation of endpoints, protocol, and checkpoint identity, plus safe fallback to Pi’s native compaction on failure.
