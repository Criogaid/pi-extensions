# @criogaid/pi-shell-distill

## 0.2.0

### Minor Changes

- 4859d4e: **Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.
  
  - In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
  - Migration is one-way. Old locations are no longer read after migration.
  - Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.

### Patch Changes

- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- 29cd205: Show plugin messages in English.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.
- 05887e2: Ship the TypeScript source instead of compiled `dist/` files; Pi loads it directly, so a source install no longer needs `npm run build`. Declare the Node.js 22.19 requirement in `engines`.
- 664c4a5: Recognize the whole remote command in `ssh host cat file.log`, so file contents read over SSH stay complete. Unwrap the text pages that current Hashline `read` returns to scripts, including partial and native ones. Results in the format of earlier Hashline `grep` versions stay in JSON.

## 0.1.0

Condense command output and keep the original available for inspection.
