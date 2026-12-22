---
"@criogaid/pi-todos": minor
---

Add a `skipped` task status for planned work the model decides not to do. Setting it requires `skipReason`. Skipped tasks stop blocking their dependents, leave active summaries, and stay visible in the panel and `/tasks`. They can be reopened. Pi shows you a notice with the reason whenever a task is skipped. The default guidance now asks the model to take tasks in ID order and to skip explicitly instead of passing over a task. Earlier versions of the plugin cannot restore a session that contains a skipped task.
