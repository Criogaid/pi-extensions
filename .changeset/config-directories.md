---
"@criogaid/pi-hashline-edit": minor
"@criogaid/pi-code-map": minor
"@criogaid/pi-shell-distill": minor
"@criogaid/pi-model-catalog": minor
"@criogaid/pi-todos": minor
"@criogaid/pi-subagents": minor
---

**Breaking:** Plugin settings now live in `extensions/<plugin>/config.json` under the user's Pi directory or a trusted project's `.pi` directory. On first use, plugins verify the new configuration before removing the old file or the corresponding settings key. If both configurations exist, a valid new configuration takes precedence. Code Map and Hashline use the same line anchor length.

- Migration rewrites files in trusted projects: it removes the `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, deletes `.pi/subagent.json`, and creates the new files. Teams that commit `.pi/` should upgrade together, because older versions no longer find those settings.
- Migration is one-way. Downgrading after it runs falls back to defaults; restore the old file or key by hand if needed.
- Once migrated, plugins ignore the old location. Edit only the new `config.json`.
