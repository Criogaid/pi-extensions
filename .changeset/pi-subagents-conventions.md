---
"@criogaid/pi-subagents": minor
---

- Save a run's full text to a temporary file when a report cuts it at 50 KiB. Direct text names the file; CodeMode returns it as `fullOutputPath`.
- Show control characters from runs, tasks, errors and tool arguments as visible escapes or spaces in cards and the status widget instead of passing them to the terminal.
- Show the configured expand key in run cards, even when the extension resolves its own copy of Pi.
- List `subagent` and `subagent_control` in the system prompt's tool list, and declare tool annotations: `subagent` runs other models; `subagent_control` reaches nothing outside Pi.
