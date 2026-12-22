# @criogaid/pi-subagents

## 0.2.0

### Minor Changes

- 4859d4e: **Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.
  
  - In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
  - Migration is one-way. Old locations are no longer read after migration.
  - Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.
- e4e7209: - Save a run's full text to a temporary file when a report cuts it at 50 KiB. Direct text names the file; CodeMode returns it as `fullOutputPath`.
  - Show control characters from runs, tasks, errors and tool arguments as visible escapes or spaces in cards and the status widget instead of passing them to the terminal.
  - Show the configured expand key in run cards, even when the extension resolves its own copy of Pi.
  - List `subagent` and `subagent_control` in the system prompt's tool list, and declare tool annotations: `subagent` runs other models; `subagent_control` reaches nothing outside Pi.
- c4e033e: Return structured CodeMode results for launches and control actions. Each dispatch has a `dispatchId` that distinguishes runs in one session. Direct results separate run status and diagnostics from worker output. Hooks or scripts that parse the previous output need updating.

### Patch Changes

- 0c93a70: Treat the Arabic letter mark (U+061C) like the other bidirectional control characters in displayed text.
- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- 29cd205: Show plugin messages in English.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.
- db25942: Continue a saved session only on the exact model it was created with. If that model is unavailable, the run fails instead of switching to another provider whose model ID looks the same. Two models with the same `provider/id` are reported as `AMBIGUOUS_MODEL`. Warnings about invalid session records no longer pass terminal controls through.

## 0.1.0

Run subagents in parallel or in the background and reuse their sessions.
