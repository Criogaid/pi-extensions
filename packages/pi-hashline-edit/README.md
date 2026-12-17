<div align="center">
  <h1>pi-hashline-edit</h1>
  <p>
    <strong>Edit specific lines in <a href="https://github.com/earendil-works/pi">Pi</a>, even when the same text appears elsewhere.</strong><br />
    Pi cites a line number and a short hash. Hashline checks both before writing.
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/v/@criogaid/pi-hashline-edit" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Line anchors** — Pi’s built-in `edit` matches a copy of the old text. Hashline lets the model cite `LINE#HASH` without reproducing whitespace or repeated snippets.
- **All-or-nothing edits** — One stale anchor stops the entire batch. The report helps you find a line that moved.
- **File preservation** — Keep the BOM, line endings and untouched bytes when editing. Writes are atomic and report whether the change reached disk.
- **Search and replace** — Use literal text or JavaScript regular expressions in both tools. Ripgrep finds candidate files.
- **Checks after edits** — Run a command such as `npm test` in the same call and see its outcome separately.
- **Adaptive output** — Read and search results fit a budget based on the model’s context window.

## Installation

Requires Pi 1.5.0 or later and local files. For remote or custom storage, set [`enabled`](#configuration) to `false` and reload Pi to restore the built-in tools.

```sh
pi install npm:@criogaid/pi-hashline-edit
```

The npm release (0.16.0) uses `settings.json`. The source version adds separate configuration files and automatic migration.

<details>
<summary>Install from source</summary>

Use Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-hashline-edit
```

</details>

## Quick start

For the `greet.ts` function shown below, try this prompt in Pi.

> Read `greet.ts` with anchors and change the greeting to include the caller’s name. Keep the rest of the file intact.

You’ll see a diff in Pi’s terminal showing just the return line changing from `"hello"` to a personalized greeting.

## Usage

### Change one occurrence

A call to `read` with `{"path":"greet.ts","anchors":true}` returns the following text. If you only know the snippet, `grep` with `anchors: true` also gives you anchors.

```text
greet.ts · 3 lines
1#EV5B§export function greet(name: string) {
2#GFYR§  return "hello";
3#FNSZ§}
```

Copy the part before `§` into an `edit` step. Supply only the new line, including its indentation.

```json
{
  "path": "greet.ts",
  "steps": [{ "action": "replace", "anchor": "2#GFYR", "lines": ["  return `hello, ${name}`;"] }]
}
```

Line 2 must still match `GFYR`. On success the model receives `{ "publication": "PUBLISHED" }`. Get fresh anchors before the next change. The one exception is after `edit`, when lines above the first change keep their anchors.

### Recover a moved line

If someone adds a line at the top between the read and the edit, Hashline writes nothing. Here’s an excerpt from the report.

```json
{
  "error": "ANCHOR_MISMATCH",
  "publication": "NOT_PUBLISHED",
  "failures": [{ "cited": "2#GFYR", "result": "shifted", "candidate": "3#CTW7", "content": "  return \"hello\";" }],
  "next": "Confirm a candidate or observed anchor is the intended target before reusing it. Otherwise use read or grep with anchors: true."
}
```

Check that `3#CTW7` points to the intended return statement before resubmitting. Hashline checks the new anchor again. If in doubt, read or search again with anchors.

Argument errors identify the field and suggest a `fix`. For a failure during or after a write, check `publication` and follow `next` before retrying. `PUBLISHED` means the change went through, `NOT_PUBLISHED` means it didn’t, and `UNKNOWN` means you need to inspect the file.

### Rename across a file and run a check

Use `replace` for repeated matches or part of a long line. This call renames every literal occurrence in `src/foo.ts` and runs the tests.

```json
{
  "path": "src/foo.ts",
  "replacements": [{ "find": "oldName", "literal": true, "replace": "newName" }],
  "then_run": { "command": "npm test", "timeout": 60 }
}
```

Action Fusion runs `then_run` through the session’s Bash tool after a successful `edit`, `replace` or `write`. Approvals and hooks still apply. A failed check leaves the file change in place. Use `write` to create a file or supply its full replacement.

## Tool reference

Hashline overrides `read`, `grep`, `edit` and `write` and adds `replace`. Paths can be relative, absolute, home-relative (`~`), prefixed with `@` or expressed as `file://` URLs. Windows also accepts `/c/...`. Pass JSON booleans for `anchors` and `literal`. In Pi codemode, each successful call returns one object. Follow `next` when present.

### `read`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | Yes | File to read. |
| `anchors` | boolean | Yes | `true` adds a header and `LINE#HASH§` prefixes. `false` returns plain lines and can save roughly a third of the tokens. |
| `offset` | integer | No | First line, starting at 1. Defaults to 1. |
| `limit` | integer | No | Positive line count. Defaults to `read.defaultLimit` (2,000). |

Returns UTF-8 `text` with CRLF displayed as LF and lone CR as `␍`. Resume at `nextOffset` if given. `lineTooLong` and `outputLimit` flag size limits. Images and files containing NUL go to Pi’s built-in reader. Images return as attachments and reach scripts as Pi image blocks.

### `grep`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `pattern` | string[] | Yes | One or more nonempty patterns. Any match selects the line. Give literal alternatives separately because `\|` is ordinary text in literal mode. |
| `literal` | boolean | Yes | `true` for text, `false` for JavaScript regex. |
| `anchors` | boolean | Yes | `true` adds edit anchors to valid UTF-8, `false` shows line numbers. |
| `path` | string[] | No | One or more existing files or directories. Defaults to the working directory. No wildcards. |
| `glob` | string[] | No | One or more ordered filename patterns, e.g. `["*.ts","!**/*.test.ts"]`. |
| `ignoreCase` | boolean | No | Defaults to ignoring case only if every pattern can be analyzed and none contains uppercase letters. |
| `context` | integer | No | 0–20 lines before and after each hit, for display only. Default 0. |
| `limit` | integer | No | Positive maximum number of matching lines across all files. Default 100. |

Directory searches follow ignore rules unless a positive glob matches. They skip `.git` and linked directories. To search a skipped path, name it directly. Files containing NUL are skipped. Invalid UTF-8 gets plain previews.

In `text`, matching rows use `§` and context rows use `¦` after the number or anchor. `matches` and `files` count hits and matching files. Check [search diagnostics](docs/limits.md#search-coverage) before treating a result as complete.

### `edit`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | Yes | Existing file. |
| `steps` | object[] | Yes | 1–64 operations on the same snapshot. |
| `steps[].action` | string | Yes | `replace`, `delete`, `insert_before`, `insert_after`, `prepend` or `append`. |
| `steps[].anchor` | string | Except `prepend`/`append` | Copy `LINE#HASH` from an anchored result or a confirmed diagnostic. |
| `steps[].end` | string | No | Inclusive last anchor for `replace` or `delete`. Omit for one line. |
| `steps[].lines` | string[] | Except `delete` | One or more new lines without CR or LF. Use `[""]` for a blank line. |

Omit unused fields or set them to `null`. Ranges cannot overlap. Insertions keep the cited line. Put all lines for a gap in one step because `insert_after` line N and `insert_before` line N+1 target the same gap. An insertion at the start of a replaced or deleted range comes first.

### `replace`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | Yes | Existing file. |
| `replacements` | object[] | Yes | One or more rules applied to the original text. Inserted text is never searched again. |
| `replacements[].find` | string | Yes | Nonempty text or JavaScript pattern. CRLF in the file reads as LF. |
| `replacements[].literal` | boolean | Yes | `true` keeps punctuation and replacement dollars literal. `false` enables regex and substitutions such as `$1`, `$<name>` and `$&`. |
| `replacements[].replace` | string | Yes | Replacement text. Use `""` to remove the match. |
| `replacements[].flags` | string | No | Extra regex flags in either mode. `g` is always active. Use `m` for per-line `^` and `$`. |

Every rule must match. Overlapping matches or a missed rule reject the batch. Regex syntax errors preserve V8’s diagnostic without switching to literal mode. Success includes the replacement count in `matches`.

### `write`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | Yes | Destination. Missing parent directories are created. |
| `mode` | string | Yes | `create` requires an absent file. `overwrite` requires an existing file. |
| `content` | string | Yes | Entire file, including the exact line endings to write. |

### Shared write options and results

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `then_run` | object | No | One command after `edit`, `replace` or `write` when `actionFusion` is enabled. |
| `then_run.command` | string | With `then_run` | Nonblank Bash command. |
| `then_run.timeout` | number | No | Seconds, greater than 0 and at most 2,147,483.647. No timeout by default. |

All three return `publication` and may include `freshness`, `freshnessError` and the separate `then_run` result. Check [write and command outcomes](docs/limits.md#write-outcomes) before repeating a command.

## Configuration

Configuration is optional. **npm 0.16.0** reads the `hashlineEdit` key in `~/.pi/agent/settings.json` or `<project>/.pi/settings.json`. For example, use `{"hashlineEdit":{"hashLen":4}}`. The project key replaces the whole user group.

**Current source** reads the options directly from the root of these files.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/extensions/pi-hashline-edit/config.json` |
| Trusted project | `<project>/.pi/extensions/pi-hashline-edit/config.json` |

```json
{
  "enabled": true,
  "actionFusion": true,
  "hashLen": 4,
  "shiftRadius": 15,
  "read": { "defaultLimit": 2000 },
  "grep": { "defaultLimit": 100, "defaultContext": 0, "regexTimeoutMs": 5000 },
  "replace": { "regexTimeoutMs": 5000 }
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Initialize and register the tools. |
| `actionFusion` | boolean | `true` | Allow `then_run`. |
| `hashLen` | integer | `4` | Hash characters per anchor, 2–8. |
| `shiftRadius` | integer | `15` | Search this many lines on each side before trying the whole file, 0–100. Set to 0 to disable recovery. |
| `read.defaultLimit` | integer | `2000` | Positive line count when `limit` is omitted. |
| `read.maxKiB` | integer | Model-based | Fixed read cap, 1–4,096 KiB. |
| `grep.defaultLimit` | integer | `100` | Positive match limit when `limit` is omitted. |
| `grep.defaultContext` | integer | `0` | Context lines per side, 0–20. |
| `grep.regexTimeoutMs` | integer | `5000` | Time per search regex evaluation, 3,000–300,000 ms. |
| `replace.regexTimeoutMs` | integer | `5000` | Time per replacement regex evaluation, 3,000–300,000 ms. |

`PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set. The source version waits for Pi’s trust decision. Only a trusted project can replace the entire user configuration. Missing or invalid options use [schema defaults](src/pi/config.ts). Other projects use user settings and defaults.

The source version automatically migrates valid `hashlineEdit` settings from either scope. A valid new file takes precedence in the same scope. Cleanup of the old key follows verification. Run `/reload` after changes.

## How it works

A hash depends on both the line number and the text. For a range, Hashline verifies only the two endpoints. Before writing, it rechecks the bytes read for this call and rejects a detected change.

### Output budgets

With a 384,000-token window, `read` gets 93.8 KiB and `grep` gets 46.9 KiB. With an unknown window they get 64 KiB and 50 KiB respectively. See [budget calculations and search limits](docs/limits.md#output-budgets).

## Limitations

- Anchors can collide and cannot prove the model read a line. A changed line can pass by chance about once in a million at the default length or once in 1,024 at `hashLen: 2`.
- Edits require local UTF-8 text without NUL bytes. Overwrites preserve symlinks and require a regular target with one hard link.
- File edits have no cross-process lock or multi-file transaction. A search may be partial. See [search coverage](docs/limits.md#search-coverage).

## Development

From the repository root, run the package checks (format, lint, types, build, unit and integration tests).

```sh
npm run check -w packages/pi-hashline-edit
```

After changing regex translation or candidate selection, also run `npm run test:cartesian -w packages/pi-hashline-edit`. A checkout loads TypeScript directly, so `/reload` picks up changes without rebuilding. In this workspace `npm pack` and `npm publish` invoke `npm run build` to precompile the tools and both regex workers with esbuild.

[Questions and bug reports](https://github.com/Criogaid/pi-extensions/issues) and pull requests are welcome.

## License

[MIT](LICENSE) · [Third-party notices and borrowed techniques](THIRD_PARTY_NOTICES.md)
