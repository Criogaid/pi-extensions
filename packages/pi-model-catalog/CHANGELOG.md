# @criogaid/pi-model-catalog

## 0.2.0

### Minor Changes

- 4859d4e: **Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.
  
  - In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
  - Migration is one-way. Old locations are no longer read after migration.
  - Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.

### Patch Changes

- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- 2aa3b6b: Cancel the background RPC startup refresh on session shutdown so late failures cannot notify a replaced session or cause an unhandled rejection.
- 29cd205: Show plugin messages in English.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.

## 0.1.0

Load chat models through inheritance, a catalog URL, or endpoint discovery.
