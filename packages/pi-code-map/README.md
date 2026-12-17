# @criogaid/pi-code-map

English · [简体中文](README.zh-CN.md)

Repo-scale structural symbol locator, Tree-sitter WASM + Markdown outline, and multi-file/symbol-anchored slice reader for [Pi](https://github.com/earendil-works/pi) (`>= 1.5.0`), producing `@criogaid/pi-hashline-edit`-compatible `LINE#HASH§` anchors on demand.

## Installation

Once published on npm, install with the following command. Until then, use the local installation below.

```sh
pi install npm:@criogaid/pi-code-map
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-code-map
```

## Configuration

This extension reads [@criogaid/pi-hashline-edit](../pi-hashline-edit/README.md) settings without a separate file. Use `~/.pi/agent/extensions/pi-hashline-edit/config.json`. If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Only trusted projects can replace the entire user configuration with `<project>/.pi/extensions/pi-hashline-edit/config.json`. Set `{"hashLen":4}` at the root (2–8, default 4). Reload Pi after changes. Code Map can still read `hashlineEdit` in legacy `settings.json` files. Hashline handles migration.

## Tools

| Tool | Purpose |
| --- | --- |
| `locate` | Single-pass ripgrep + cached Tree-sitter WASM search across the repository: returns ranked definitions with line spans and references grouped by enclosing symbol, with optional `readDefs: true` inline definition bodies (and `anchors: true` when editing). |
| `outline` | Batch symbol/heading outlines with exact line spans for files. A directory gives one row of top-level symbols per supported direct source file. Uses cached Tree-sitter WASM and Markdown parsing with a shared output budget. |
| `read_slice` | Read disjoint `symbols[]` and/or `ranges[]` from one file (`path`) or up to 12 files (`files[]`; omit `symbols`/`ranges` in a batch item to read the whole file). Add `bundle: "local"` to a TypeScript or JavaScript symbol read to include directly referenced same-file declarations. Pass `anchors: true` for exact `LINE#HASH§` edit anchors. |

`locate` skips files over 2 MiB. If any requested definition or reference search returns no hits, the output mentions this limit once per call. A direct `path` to an oversized file reports its name and byte size.

Use only `/` as the path separator in `glob`. Entries containing `\` are rejected. Use `[[]` for a literal opening bracket, as in `[[]id[]].ts` to match `[id].ts`.

`readDefs: true` reserves space for the index and uses the remainder for bodies and omission notices. `details.omittedBodies` counts bodies with no source shown. Partial bodies include a resume position.

```ts
outline({ paths: ["src/auth"] })
read_slice({ path: "src/auth/login.ts", symbols: ["handleLogin"], bundle: "local", anchors: true })
```

Directory outlines sort direct children by filename. Defaults show up to six top-level symbols per file and scan up to 60 supported files per directory per call. Use `filter` for symbol names and `maxDepth` to expand members.

`bundle: "local"` puts dependencies after requested slices and shows shared declarations once. It resolves one level of same-file references against the current snapshot, including private methods and fields, overloads, merged declarations, and types and values sharing a name. Multiple matches include dependencies for every match. In batches set `bundle` on each relevant `files[]` entry.

Long-line previews in `read_slice` include anchors when the full anchor and preview fit. Otherwise the output reports truncation.

Pi cards show aligned line numbers and syntax highlighting for `read_slice` and `locate` bodies. A `›` marks common indentation per file block. Hashes stay in the tool text. Expand the card for full results.

## Codemode

Direct calls return text. Successful `tools.*` calls return an object with the same body in `text`. Replace `text(result)` with `text(result.text)` in display scripts.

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

## Key Properties

- **Fingerprint-validated AST cache**: caches parsed outlines by `(ino, size, mtimeNs, ctimeNs)` verified before and after read so repeated `locate`, `outline`, and `read_slice(symbols)` calls avoid redundant WASM parsing without serving stale entries.
- **Declaration coverage**: `outline` lists functions, methods (qualified by class, Go receiver type, or Rust `impl` base type), classes/structs/interfaces/traits/enums, namespaces/modules (including C# file-scoped namespaces), type aliases/`typedef`s, top-level constants (TS/JS `const`/exports including destructuring & multi-declarators, Go `const`, Rust `const`/`static`, C/C++ `const`/`constexpr` & `#define`), and includes attached decorators/attributes in symbol spans.
- **Water-filling batch budgets**: small files keep 100% of their natural size while unused budget flows to larger files, avoiding artificial mid-batch truncation.
- **Strict Hashline compatibility**: snapshots effective `hashLen` per workspace on `session_start` (with zero startup subprocess overhead), rejects invalid UTF-8 and NUL bytes, and matches Hashline's FNV-1a Crockford base32 anchors byte-for-byte.

## Measured `o200k_base` BPE Savings (Historical 6-File Baseline, `hashLen=2`)

The table below records the original `d84110a` 6-file benchmark measured with `hashLen=2`; run `npm run bench` (defaults to 5 repository files with `hashLen=4`) or `npm run bench -- <files...>` to measure your own corpus.

| File | Lines | Parse | Full (`anchors:true`) | Full (`anchors:false`) | `outline` | `outline` + 2 anchored symbols |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `User32Hook.cpp` (C++) | 4,060 | 57.6ms | 53,128 tok | 31,003 (-41.6%) | 3,508 (-93.4%) | 3,796 (-92.9%) |
| `openai_codex_transform.go` (Go) | 2,337 | 12.8ms | 31,885 tok | 19,855 (-37.7%) | 2,007 (-93.7%) | 2,233 (-93.0%) |
| `LocaleEmulator.cpp` (C++) | 702 | 3.8ms | 9,493 tok | 6,186 (-34.8%) | 468 (-95.1%) | 1,073 (-88.7%) |
| `Program.cs` (C#) | 370 | 10.4ms | 4,369 tok | 2,665 (-39.0%) | 320 (-92.7%) | 1,621 (-62.9%) |
| `edit-tool.ts` (TS) | 339 | 5.5ms | 4,881 tok | 3,330 (-31.8%) | 533 (-89.1%) | 914 (-81.3%) |
| `token-efficiency-proposals.md` (MD) | 147 | 0.4ms | 7,079 tok | 6,382 (-9.8%) | 578 (-91.8%) | 2,828 (-60.1%) |
| **Total** | **7,955** | **90.5ms** | **110,835 tok** | **69,421 (-37.4%)** | **7,414 (-93.3%)** | **12,465 (-88.8%)** |

## Verification

Run in the package directory.

```bash
npm run build
npm test
npm run bench
```
