---
"@criogaid/pi-codex-compaction": patch
---

Local clock execution events now include structured results. `clock.curr_time` reports the UTC instant in `utc`, and `clock.sleep` reports measured `elapsedMs` and whether steering interrupted the wait in `interrupted`. Both tools keep their existing model-only exposure and text.
