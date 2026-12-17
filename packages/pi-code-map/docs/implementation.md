# How Code Map finds symbols and measures token use

English · [简体中文](implementation.zh-CN.md)

## Search and parsing

[`locate`](../README.md#locate) combines queries in one ripgrep scan per pass. If ripgrep is unavailable, Node scans instead. The first pass respects ignore rules. If you supplied `path`, a second pass can search ignored files for queries with neither a definition nor a reference outside comments. Resolved queries keep their original results.

Each pass searches files up to 2 MiB, keeps up to 200 matching lines per file and selects up to 80 candidate files to parse. The Node scanner also has a 2,000-file scan cap. A partial scan notice identifies limits reached. Narrow the path or glob to investigate missing results.

### What appears in an outline

Tree-sitter WASM parses TypeScript, TSX, JavaScript, JSX, Python, Go, C, C++, C#, Rust and Java. Markdown and MDX use heading outlines.

- Functions and methods include the enclosing class, Go receiver type or Rust `impl` base type where applicable. Attached decorators and attributes belong to the declaration’s line span.
- Outlines include classes, structs, interfaces, traits, enums, namespaces, modules, type aliases and `typedef` declarations, including file-scoped namespaces in C#.
- Top-level declarations include TS/JS `const` and exports (including destructuring and multiple declarators), Go `const`, Rust `const` and `static`, and C/C++ `const`, `constexpr` and `#define`.

### Reusing a parse

`locate`, `outline` and symbol-based `read_slice` share cached outlines. Code Map compares `(ino, size, mtimeNs, ctimeNs)` before and after reading and checks the fingerprint again before caching or reusing an outline. A stable file can skip another WASM parse.

## Output and anchors

Batch output uses water filling. Small files that fit get their full results. The remaining space is redistributed among larger files. `outline` shares 24,000 UTF-16 code units across the batch and `read_slice` shares 32,000. `locate` has its own 24,000-unit budget for the index and bodies.

At `session_start`, Code Map snapshots the effective [`hashLen`](../README.md#configuration) per workspace without starting a subprocess. If a headless session skips that event, the first call that needs the length captures it. Code Map rejects invalid UTF-8 and NUL bytes. Its FNV-1a hashes use Crockford base32 and match Hashline’s anchors byte for byte at the same length.

## Benchmarks

### Historical six-file sample

The original run at `d84110a` counted `o200k_base` BPE tokens with `hashLen=2`. Percentages compare each column to reading the same files in full with anchors. The last column includes both the outline and the anchored source of two selected symbols per file.

| File | Lines | Parse | Full (`anchors:true`) | Full (`anchors:false`) | `outline` | `outline` + 2 anchored symbols |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `User32Hook.cpp` (C++) | 4,060 | 57.6ms | 53,128 tok | 31,003 (-41.6%) | 3,508 (-93.4%) | 3,796 (-92.9%) |
| `openai_codex_transform.go` (Go) | 2,337 | 12.8ms | 31,885 tok | 19,855 (-37.7%) | 2,007 (-93.7%) | 2,233 (-93.0%) |
| `LocaleEmulator.cpp` (C++) | 702 | 3.8ms | 9,493 tok | 6,186 (-34.8%) | 468 (-95.1%) | 1,073 (-88.7%) |
| `Program.cs` (C#) | 370 | 10.4ms | 4,369 tok | 2,665 (-39.0%) | 320 (-92.7%) | 1,621 (-62.9%) |
| `edit-tool.ts` (TS) | 339 | 5.5ms | 4,881 tok | 3,330 (-31.8%) | 533 (-89.1%) | 914 (-81.3%) |
| `token-efficiency-proposals.md` (MD) | 147 | 0.4ms | 7,079 tok | 6,382 (-9.8%) | 578 (-91.8%) | 2,828 (-60.1%) |
| **Total** | **7,955** | **90.5ms** | **110,835 tok** | **69,421 (-37.4%)** | **7,414 (-93.3%)** | **12,465 (-88.8%)** |

The smaller outputs answer narrower questions. Savings depend on the files and the amount of source you need to read. These six examples do not predict the cost of a full review.

### Measure a checkout

From the repository root, build once. The first benchmark uses the default files. The second shows how to supply your own paths relative to the package directory.

```sh
npm run build -w packages/pi-code-map
npm run bench -w packages/pi-code-map
npm run bench -w packages/pi-code-map -- src/core/outline.ts src/core/locate.ts
```

The current script uses `hashLen=4`. It checks five repository paths, skips missing defaults and falls back to the package README if none exist. Explicitly named files must exist. The banner says whether it loaded `ai-tokenizer` for exact `o200k_base` counts or estimated tokens by dividing the UTF-16 length by four and rounding up.

The script times `outlineFile` and counts the full anchored text, plain text, outline, and outline plus anchored slices. It selects the first two entries with `endLine - startLine` between 4 and 120 inclusive. If fewer qualify, the output shows how many were used. This run uses different inputs and settings from the historical table.
