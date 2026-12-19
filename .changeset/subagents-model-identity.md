---
"@criogaid/pi-subagents": patch
---

Continue a saved session only on the exact model it was created with. If that model is unavailable, the run fails instead of switching to another provider whose model ID looks the same. Two models with the same `provider/id` are reported as `AMBIGUOUS_MODEL`. Warnings about invalid session records no longer pass terminal controls through.
