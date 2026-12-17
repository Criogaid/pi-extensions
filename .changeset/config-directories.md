---
"@criogaid/pi-hashline-edit": minor
"@criogaid/pi-code-map": minor
"@criogaid/pi-shell-distill": minor
"@criogaid/pi-model-catalog": minor
"@criogaid/pi-todos": minor
"@criogaid/pi-subagents": minor
---

Plugin settings now live in `extensions/<plugin>/config.json`. On first use, plugins verify the new configuration before removing the old file or the corresponding settings key. If both configurations exist, a valid new configuration takes precedence. Code Map and Hashline use the same line anchor length.
