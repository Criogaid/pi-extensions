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

Requires Pi 1.5.0 or later; an older Pi stops at load with an error stating this. Code Map is unpublished. Install from source with Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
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

With `readDefs: true`, the index gets space first. The rest goes to bodies and omission notices. A note counts the definitions with no complete line shown. A partial body lists the lines left to read. Long reference lines are cut to 140 characters around the match and never carry an anchor.

### `outline`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `paths` | string[] | Yes | 1–20 files or directories. |
| `filter` | string | No | Case-insensitive substring of the name, qualified name or signature. |
| `maxDepth` | integer | No | Nesting depth, 0–4. Defaults to 2 for files and 0 for directories. Raise it to include members. For Markdown, 0 includes levels 1 and 2. |

Files return symbols or headings with inclusive line spans. A directory shows one row per supported direct child, up to six symbols per file and 60 files per directory per call. By default those rows show top-level symbols. Closing notes separate files that were not scanned from scanned files that did not fit.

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

When a file does not fit, the text ends with its unread lines as `remaining` and, for local dependencies, `remainingDependencies`. Pass them back as `ranges` with the same `anchors`, without `symbols` or `bundle`, and leave `contextLines` at 0.

### Codemode results

Direct calls return text. `tools.*` calls in a script return data without the display text. Lines count from 1 and both ends are inclusive. Optional fields are left out when they have nothing to say. Run `return await api("read_slice")` to see a tool’s full type.

| Tool | Result |
| --- | --- |
| `locate` | `results` with `query`, `defs` and `refs` per distinct query, plus `bodies` with `readDefs: true`. |
| `outline` | `results` in request order. A file has `path` and `symbols`, a directory has `path` and `files`. |
| `read_slice` | `files` in request order, each with `path`, `slices` and, for `bundle: "local"`, `dependencies`. |

Frequent records are arrays with fixed positions.

| Field | Record |
| --- | --- |
| File `symbols` | `[qualifiedName, start, end, kind, signature, depth?]` |
| Directory `files[].symbols` | `[qualifiedName, start, end, kind]`, or `[qualifiedName, start, end, kind, null, depth]` below the top level |
| `defs` | `[path, symbol, bodyIndex?]`, where `symbol` is a file symbol and `bodyIndex` is an index in `bodies` from 0 |
| `refs` | `[path, enclosing, [[line, snippet], ...]]`, where `enclosing` is `[qualifiedName, start, end, kind, signature?]` or `null` at top level |

A slice or body holds `start` and `text` when plain, or `lines` of `[anchor, content]` with `anchors: true`. Each anchor goes straight to Hashline’s `edit`. A slice read by symbol also has `symbols` of `[qualifiedName, start, end]` with each full span, even if the slice was cut.

For a targeted edit, change the original `content` and keep its anchor. Direct output can show both CR and a literal `␍` as `␍`. Split plain slice or body text with `/\r?\n/` to preserve a CR at the end of a line. Text alone cannot identify a particular occurrence when two blocks match.

```js
const result = await tools.locate({ queries: ["handleLogin"], path: "src", readDefs: true });
if (result.error) return result;
const [{ defs, refs }] = result.results;
return {
  definitions: defs.map(([path, [name, start], bodyIndex]) => ({
    at: `${path}:${start}`,
    name,
    code: result.bodies[bodyIndex]?.text,
  })),
  callers: refs.map(([path, enclosing]) => `${path} ${enclosing?.[0] ?? "(top level)"}`),
};
```

#### Errors and partial results

Check `error` first. A failed call returns a stable code such as `PATH_NOT_FOUND` in `error`, with the explanation in `message`. In a batch, a failed item keeps its place as `{ path, error, message }`. If every item fails, the top level also has `error`. It is `BATCH_FAILED` for several items and the item’s own code for one. Arguments that fail validation and calls blocked by Pi still reject the promise.

| Field | Meaning |
| --- | --- |
| `truncated` | The output budget cut this result. |
| `omittedSymbols`, `omittedFiles`, `omittedDefs`, `omittedRefs`, `omittedBodies` | Known entries that were not returned. |
| `unscannedFiles` | Source files in a directory past the 60-file limit. |
| `scanLimit`, `parseLimit` | File limits per pass that `locate` reached. |
| `matchLimit` | `locate` reached its limit on matches per file or scan. |
| `missingSymbols` | Requested names with no match in the file. |
| `unsupported` | The file type has no parser, so an empty `symbols` says nothing about its contents. |
| `failedFiles` | Files that `locate` could not read again for their bodies. |

#### Read a long file in pages

A script gets up to the `read_slice` budget per file, even in a batch: a quarter of the model's context window in UTF-8 bytes, or 32,000 bytes when the window is unknown. `remaining` uses the same objects as `ranges`. Send at most 32 at a time and keep the rest for later calls.

```js
let ranges = [{ start: 1, end: 5000 }];
const lines = [];
while (ranges.length > 0) {
  const result = await tools.read_slice({
    path: "src/auth/login.ts",
    ranges: ranges.slice(0, 32),
    anchors: true,
  });
  if (result.error) return result;
  const [file] = result.files;
  if (file.lineTooLong) return `Line ${file.remaining[0].start} is too long to read`;
  lines.push(...file.slices.flatMap((slice) => slice.lines));
  ranges = [...(file.remaining ?? []), ...ranges.slice(32)];
}
return lines.filter(([, content]) => content.includes("TODO")).map(([anchor]) => anchor);
```

Read `remainingDependencies` the same way. `pendingSymbols` gives the spans of symbols without any returned line. If the file changes between calls, the pages may not match.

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

- `locate` skips files over 2 MiB. If any requested definition or reference search has no hits, the output mentions the limit once per call. A direct `path` to an oversized file fails with `FILE_TOO_LARGE`, its size in bytes and the limit.
- Treat a partial scan or truncated output as incomplete. Narrow `path` or `glob` before concluding that a symbol has no callers.
- Code Map rejects invalid UTF-8 and NUL bytes. A line too long for the output appears as a preview with its line number and no anchor. It counts as unread and cannot be edited from the preview.

## Development

Run from the repository root. The check runs Biome, type checks and tests. Pi loads the TypeScript source directly, so `/reload` picks up changes.

```sh
npm run check -w packages/pi-code-map
npm run bench -w packages/pi-code-map
```

## License

[MIT](LICENSE)
