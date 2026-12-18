---
"@criogaid/pi-hashline-edit": minor
---

- Declare tool annotations for permission extensions: `read` and `grep` are read-only, idempotent and closed-world; `edit`, `write` and `replace` are destructive, and open-world when Action Fusion lets them run `then_run` commands.
- Show bidi controls and Unicode line or paragraph separators in cards as `\uXXXX`, like other terminal controls, instead of passing them to the terminal or showing a space.
- Show a grep card's rows as plain text when another extension's hook changed the result text, instead of grouping the changed text by file.
- Declare the Node.js 22.19 requirement in `engines`.
