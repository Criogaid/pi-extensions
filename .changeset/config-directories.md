---
"@criogaid/pi-hashline-edit": minor
"@criogaid/pi-code-map": minor
"@criogaid/pi-shell-distill": minor
"@criogaid/pi-model-catalog": minor
"@criogaid/pi-todos": minor
"@criogaid/pi-subagents": minor
---

**Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.

- In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
- Migration is one-way. Old locations are no longer read after migration.
- Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.
