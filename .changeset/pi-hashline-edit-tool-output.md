---
"@criogaid/pi-hashline-edit": minor
---

CodeMode now receives raw text pages or editable line tuples, grouped grep rows with zero-based indices, and structured failures with recovery data. Check `error` before using an outcome. Scripts no longer need to parse Hashline display text. Models adapt from the current tool schema; update any hook or saved script that parses the previous text or fields.

Direct reads mark partial or ambiguous text, previews omit edit anchors, and compact mutation receipts precede command output. Saved tool results remain readable.

Tool descriptions are shorter. CodeMode's `api()` lists operation-specific errors and shows when command output is available.
