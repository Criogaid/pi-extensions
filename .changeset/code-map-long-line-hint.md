---
"@criogaid/pi-code-map": patch
---

When `locate` cannot show a very long line of a definition, its advice now uses the `read_slice` budget of the active model instead of a fixed size.
