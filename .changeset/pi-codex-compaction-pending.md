---
"@criogaid/pi-codex-compaction": minor
---

Add persistent reasoning and update V2 transport, retries and reasoning effort handling.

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
