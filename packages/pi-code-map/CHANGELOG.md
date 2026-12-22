# @criogaid/pi-code-map

## 0.2.0

### Minor Changes

- e3bc005: - Count output budgets in UTF-8 bytes instead of UTF-16 code units, so text with CJK or emoji no longer exceeds the stated size. Truncation notices name byte budgets, such as `by 32000-byte budget`, and a long line reports its size in bytes.
  - Scale budgets with the active model's context window: `read_slice` gets a quarter, `outline` and `locate` an eighth, with at least 4,096 bytes. An unknown window keeps 24,000 bytes for `outline` and `locate` and 32,000 for `read_slice`. Script results use the same budgets.
- 4353307: - Ship the TypeScript source instead of compiled `dist/` files; Pi loads it directly, so a source install no longer needs `npm run build`. Declare the Node.js 22.19 requirement in `engines`.
  - Declare `locate`, `outline` and `read_slice` read-only, idempotent and closed-world, so permission extensions no longer treat them as destructive.
- 4859d4e: **Breaking:** Plugin settings move to `extensions/<plugin>/config.json` in the Pi agent directory or a trusted project's `.pi` directory. Old settings migrate on first load after the new file is verified. A valid new file takes precedence over old settings.
  
  - In trusted projects, Hashline and Shell Distill remove their `hashlineEdit` and `shellDistill` keys from `.pi/settings.json`, and Subagents deletes `.pi/subagent.json`.
  - Migration is one-way. Old locations are no longer read after migration.
  - Code Map reads Hashline's `hashLen` from the same files and reads project values only in trusted projects.
- c193a62: CodeMode returns per-file slices with continuations, outline tuples, grouped references and shared definition bodies. Failures are reported in `error`. Hooks or scripts that parse the previous output need updating.
  
  Direct output marks partial results and centers long snippets on matches. Shortened lines carry no edit anchors.

### Patch Changes

- 0c93a70: Treat the Arabic letter mark (U+061C) like the other bidirectional control characters in displayed text.
- 1ad89b5: Include English and Simplified Chinese technical guides in the npm package.
- 7583da4: Tool cards no longer let bidirectional control characters from source code or arguments reorder the displayed text, and line breaks in a query or path stay on the title line.
- dc0aa88: When `locate` cannot show a very long line of a definition, its advice now uses the `read_slice` budget of the active model instead of a fixed size.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.
- 151bb68: Preserve line-final carriage returns in slices and definition bodies, including at page boundaries. Previews mark displayed carriage returns.

## 0.1.0

Find and read code by symbol and generate outlines of files and directories.
