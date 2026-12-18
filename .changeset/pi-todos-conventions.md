---
"@criogaid/pi-todos": minor
---

- Return UPPER_SNAKE error codes: `INVALID_ARGUMENTS`, `NOT_FOUND`, `INVALID_GRAPH`, `ABORTED` and `STORAGE_ERROR`. A failed batch item is reported as `index` instead of `operationIndex`. Hooks or scripts that parse the old values need updating.
- Count the summary, detail and current-task context budgets in UTF-8 bytes. Non-ASCII task text fits fewer records per page.
- Declare tool annotations: `TaskRead` is read-only; `TaskWrite` changes only the session's task list.
