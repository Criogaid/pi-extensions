# @criogaid/pi-hashline-edit

## 0.17.0

### Minor Changes

- 4859d4e: **Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.
  
  - In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
  - Migration is one-way. Old locations are no longer read after migration.
  - Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.
- 957acd6: - Declare tool annotations for permission extensions: `read` and `grep` are read-only, idempotent and closed-world; `edit`, `write` and `replace` are destructive, and open-world when Action Fusion lets them run `then_run` commands.
  - Show bidi controls and Unicode line or paragraph separators in cards as `\uXXXX`, like other terminal controls, instead of passing them to the terminal or showing a space.
  - Show a grep card's rows as plain text when another extension's hook changed the result text, instead of grouping the changed text by file.
  - Declare the Node.js 22.19 requirement in `engines`.
- 5c5f416: CodeMode receives raw text pages or editable line tuples, grouped grep rows with zero-based indices, and structured failures with recovery data in `error`. Hooks or scripts that parse the previous output need updating.
  
  Direct reads mark partial or ambiguous text, previews carry no edit anchors, and mutation receipts precede command output. Tool descriptions are shorter, and `api()` lists errors per operation.

### Patch Changes

- 0c93a70: Treat the Arabic letter mark (U+061C) like the other bidirectional control characters in displayed text.
- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- 29cd205: Show plugin messages in English.
- 14a8b2f: Make terminal cards easier to read. Model-facing output is unchanged.
  
  - Long report rows wrap under their own indentation instead of starting at column 0.
  - An anchor failure shows the observed row as `line N now: …`; the anchor appears when the card is expanded.
  - `next` appears dimmed as `model next:`, since it instructs the model.
  - Missing paths show relative to the session directory or with `~`, as call headers do.
  - The grep header quotes literal patterns (`"TODO"`), shows each regex between slashes (`/a/, /b/`), and shows bare patterns while `literal` is still streaming.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.
- 51b027f: Edit lines may contain literal carriage returns, including at the end of a line. Reads, searches and anchor recovery note when `␍` stands for a CR.

## 0.16.0

Read, search, edit, replace, and write files with line hashes to verify edits.
