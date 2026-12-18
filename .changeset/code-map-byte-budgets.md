---
"@criogaid/pi-code-map": minor
---

- Count output budgets in UTF-8 bytes instead of UTF-16 code units, so text with CJK or emoji no longer exceeds the stated size. Truncation notices name byte budgets, such as `by 32000-byte budget`, and a long line reports its size in bytes.
- Scale budgets with the active model's context window: `read_slice` gets a quarter, `outline` and `locate` an eighth, with at least 4,096 bytes. An unknown window keeps 24,000 bytes for `outline` and `locate` and 32,000 for `read_slice`. Script results use the same budgets.
