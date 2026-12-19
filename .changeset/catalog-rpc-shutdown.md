---
"@criogaid/pi-model-catalog": patch
---

Cancel the background RPC startup refresh on session shutdown so late failures cannot notify a replaced session or cause an unhandled rejection.
