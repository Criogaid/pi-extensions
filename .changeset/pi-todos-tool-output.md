---
"@criogaid/pi-todos": minor
---

TaskRead and TaskWrite now omit `ok` from direct JSON, CodeMode results and nested active summaries. Check `"error" in result` for failures and read the code from `result.error`. The field, message, operation index and task ID are now top-level properties when available. Models adapt from the current tool schema; update any hook or saved script that parses the previous text or fields.

After `storage_error`, the active summary and further reads reflect only the unchanged in-memory state. Reload the session and verify saved tasks before retrying creates. Existing snapshots and historical results remain readable.
