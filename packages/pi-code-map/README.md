<div align="center">
  <h1>pi-code-map</h1>
  <p>
    <strong>Find a definition and its callers in <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Explore a directory, then read just the symbols or lines you need across files.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Symbol search** — Find ranked definitions with line spans and see references grouped by the symbol that contains them.
- **File and directory outlines** — Browse source declarations and Markdown headings before opening a large file.
- **Selective reads** — Combine symbols and line ranges across up to 12 files. Include nearby code or directly referenced declarations in the same JavaScript or TypeScript file.
- **Edit anchors** — Request `LINE#HASH§` prefixes compatible with [@criogaid/pi-hashline-edit](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-hashline-edit/README.md) on the files you plan to change.

## Installation

Requires Pi 1.5.0 or later. Code Map is unpublished. Install from source with Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-code-map
```

## Quick start

In a project with a `handleLogin` function, try this prompt in Pi.

> Find `handleLogin` under `src`, show its implementation and list the functions that call it.

The `locate` card shows the definition’s file and line range, references grouped by enclosing symbol and the requested code. Expand it to see the full result.

## Usage

### Find a definition and its uses

Ask for the body in the same call. Add `anchors: true` if you plan to edit it.

```ts
locate({ queries: ["handleLogin"], path: "src", readDefs: true, anchors: true })
```

In Pi, `locate` bodies and `read_slice` results have aligned line numbers and syntax highlighting. A `›` marks indentation common to a file block. The hashes stay in the tool text for editing.

### Explore a directory and follow local dependencies

```ts
outline({ paths: ["src/auth"] })
read_slice({ path: "src/auth/login.ts", symbols: ["handleLogin"], bundle: "local", anchors: true })
```

The outline lists direct source files in filename order. The second call reads `handleLogin`, then appends the same-file declarations it references. If the name matches several symbols, each contributes dependencies. Shared declarations appear once.

`bundle: "local"` follows one level of references in the current snapshot. It includes private methods and fields, overloads, merged declarations and types and values that share a name.

### Read several files together

Use `files` to combine a function you plan to edit with a few lines of a related file. Here both get two lines of context on either side. Only `login.ts` gets anchors.

```ts
read_slice({
  files: [
    { path: "src/auth/login.ts", symbols: ["handleLogin"], anchors: true },
    { path: "src/auth/session.ts", ranges: [{ start: 1, end: 8 }] }
  ],
  contextLines: 2
})
```

For a whole file within the output budget, supply just its `path` inside `files`. Use `symbols` and `ranges` together for noncontiguous selections.

## Tool reference

### `locate`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `queries` | string[] | Yes | 1–10 nonempty symbol names. |
| `path` | string | No | File or directory to search. Defaults to the working directory. |
| `glob` | string[] | No | Up to 10 ordered path patterns. Prefix exclusions with `!`. |
| `include` | string | No | `defs`, `refs` or `both` (default). |
| `readDefs` | boolean | No | Include definition bodies when showing definitions. Default `false`. |
| `anchors` | boolean | No | Prefix body lines with edit anchors. Default `false`. |
| `maxRefsPerQuery` | integer | No | Show 1–60 references per query, default 20. |

Use `/` in globs, even on Windows. A backslash is rejected. Use `[[]` for a literal opening bracket, as in `[[]id[]].ts` to match `[id].ts`.

With `readDefs: true`, the index gets space first. The rest goes to bodies and omission notices. `details.omittedBodies` counts bodies with no source shown. A partial body includes a resume position.

### `outline`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `paths` | string[] | Yes | 1–20 files or directories. |
| `filter` | string | No | Case-insensitive substring of the name, qualified name or signature. |
| `maxDepth` | integer | No | Nesting depth, 0–4. Defaults to 2 for files and 0 for directories. Raise it to include members. For Markdown, 0 includes levels 1 and 2. |

Files return symbols or headings with inclusive line spans. A directory shows one row per supported direct child, up to six symbols per file and 60 files per directory per call. By default those rows show top-level symbols.

### `read_slice`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | Single file | File to read. Supply at least one symbol or range. |
| `files` | object[] | Batch | 1–12 entries, each with a required `path` and optional selections and settings below. |
| `symbols` | string[] | No | Up to 32 names per file. Use a qualified name from `outline` to narrow the match. |
| `ranges` | object[] | No | Up to 32 inclusive ranges per file. Each needs integer `start` and `end`, counted from 1. |
| `bundle` | string | No | `"local"` requires at least one JS or TS symbol. Omit to read only requested slices. |
| `anchors` | boolean | No | Include `LINE#HASH§` prefixes. Default `false`. |
| `contextLines` | integer | No | Extra lines per side, 0–20. Default 0. |

With `files`, put `path`, `symbols`, `ranges` and `bundle` inside each applicable entry. Only `anchors` and `contextLines` can be shared at the top level. Per-file values override them. A range must start inside the file with `start ≤ end`. The end is clipped to the last line.

### Codemode results

Direct calls return text. Successful `tools.*` calls return an object with the same body in `text`. To display it in a script, change `text(result)` to `text(result.text)`.

| Tool | Fields besides `text` |
| --- | --- |
| `locate` | `totalDefs`, `totalRefs`, `omittedBodies`, `candidateFiles`, `truncated`. Counts cover the scan, including hits omitted for space. |
| `outline` | `files` (paths requested), `succeeded` (paths outlined). |
| `read_slice` | `files`, `slices` (resolved slices), `truncated`. Files follow request order, with one entry for a single file. |

Successful `read_slice` entries contain `ok: true`, `path`, `totalLines`, `shownRanges`, `missingSymbols` and `truncated`. Ranges are inclusive, in display order, and include long-line previews. Failed batch entries contain `ok: false`, `path` and `error`. A whole-call failure throws with the original error text.

```js
const result = await tools.read_slice({
  path: "src/auth/login.ts",
  symbols: ["handleLogin"],
});
text(result.files.flatMap((file) => file.ok ? file.shownRanges : []));
```

A batch with no successes fails as a whole. Check the individual entries when a batch partly succeeds.

## Configuration

Optional. Code Map reads Hashline’s configuration and needs no separate file.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/extensions/pi-hashline-edit/config.json` |
| Trusted project | `<project>/.pi/extensions/pi-hashline-edit/config.json` |

```json
{
  "hashLen": 4
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `hashLen` | integer | `4` | Hash characters per line anchor, 2–8. |

`PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set. A trusted project’s settings replace the entire user group. A missing or invalid length in the selected group defaults to 4. Untrusted projects use user settings and defaults. Run `/reload` after changes.

Code Map also reads `hashlineEdit` in user or project `settings.json`. A valid dedicated file takes precedence in the same scope. Hashline’s source version handles migration. If using npm Hashline 0.16.0, keep the length in `settings.json` and avoid conflicting values in the dedicated file.

## How it works

`locate` searches for candidates with ripgrep and uses cached Tree-sitter WASM outlines to identify declarations. Markdown uses a heading parser. Code Map checks file fingerprints before reusing outlines and shares output space across a batch. See [supported declarations, caching and anchors](docs/implementation.md).

## Benchmarks

In the historical six-file sample (`d84110a`, `o200k_base` BPE, `hashLen=2`), full anchored reads cost 110,835 tokens. Outlines alone used 7,414 (93.3% fewer). Outlines plus two anchored symbols per file used 12,465 (88.8% fewer). The current benchmark uses `hashLen=4` and different inputs. See the [per-file measurements and method](docs/implementation.md#benchmarks).

## Limitations

- `locate` skips files over 2 MiB. If any requested definition or reference search has no hits, the output mentions the limit once per call. A direct `path` to an oversized file reports its name and size in bytes.
- Treat a partial scan or truncated output as incomplete. Narrow `path` or `glob` before concluding that a symbol has no callers.
- Code Map rejects invalid UTF-8 and NUL bytes. A long-line preview in `read_slice` includes the anchor only when the full anchor and preview fit. Otherwise the result reports truncation.

## Development

Run from the repository root. The check runs type checks and tests against source, then builds the extension. Pi loads `dist`, so rebuild before reloading changes or benchmarking.

```sh
npm run check -w packages/pi-code-map
npm run bench -w packages/pi-code-map
```

## License

[MIT](LICENSE)
