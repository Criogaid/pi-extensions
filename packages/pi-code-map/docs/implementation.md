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

### Symbol kinds

Scripts get a `kind` with every symbol. `outline` and `locate` share one classification across languages.

| Group | Kinds |
| --- | --- |
| Types | `class`, `interface`, `struct`, `union`, `enum`, `record`, `trait`, `impl`, `type`, `annotation`, `delegate` |
| Scopes | `namespace`, `module` |
| Callables | `function`, `method`, `constructor`, `destructor`, `macro` |
| Values | `const`, `variable`, `static`, `field`, `property` |
| Markdown | `h1` to `h6` |

Some grammars use one node for functions and methods. Code Map then looks at the enclosing declaration in the same file. When that cannot settle it, `kind` keeps the Tree-sitter node type. For example, `void Store::save() {}` stays `function_definition` when `Store` is declared in a header, since it could be a class or a namespace.

### Reusing a parse

`locate`, `outline` and symbol-based `read_slice` share cached outlines. Code Map compares `(ino, size, mtimeNs, ctimeNs)` before and after reading and checks the fingerprint again before caching or reusing an outline. A stable file can skip another WASM parse.

## Output and anchors

Budgets count UTF-8 bytes and scale with the active model's declared context window, counted up to 4 MiB: `read_slice` gets a quarter, `outline` and `locate` an eighth, and no budget falls below 4,096 bytes. When the window is unknown, `outline` and `locate` get 24,000 bytes and `read_slice` 32,000. The same call on the same files returns the same bytes for the same window.

Batch output uses water filling. Small files that fit get their full results. The remaining space is redistributed among larger files. `outline` and `read_slice` share their budget across the batch; `locate` spends its budget on the index and bodies. A direct call gets the same text with or without CodeMode. Line positions in card layouts stay in UTF-16 code units, since they slice JavaScript strings; snippet and signature widths are display caps in characters, not output budgets.

Text keeps whole lines only. When a file is cut, its notice lists the unread ranges as `remaining` and `remainingDependencies`. If not even the first unread line fits, a preview shows its line number without a hash. The notice says whether that line fits in a call of its own.

### Data for scripts

[Script results](../README.md#codemode-results) come from the same parse and file snapshot as the text, without reading the file again. They have their own budgets, so a script can receive more than the text shows. Sizes are in UTF-8 bytes of the serialized records, using the same window-scaled values as the text.

| Tool | Budget |
| --- | --- |
| `read_slice` | The `read_slice` budget per file, counting lines as the text would display them. |
| `outline` | The `outline` budget of serialized records per requested path. |
| `locate` | The `locate` budget of serialized definitions and references per call, shared by the queries, and another for body lines, shared by the files. |

Only complete records are returned, always from the start of each list. The last group of references may keep just its first lines. Repeating a call on unchanged files gives the same result.

- **Source lines** — `text` preserves the BOM and standalone CR. It joins lines with LF, using CRLF after a line whose content ends in CR. For example, `["a\r", "b"]` becomes `"a\r\r\nb"`. Split each page with `/\r?\n/` before combining adjacent ranges. No separator follows the last line. Direct output displays standalone CR as `␍` and warns about the substitution.
- **Merged slices** — Adjacent and overlapping selections become one slice. Its `symbols` still list every requested symbol. Lines you asked for are removed from `dependencies`.
- **Shared bodies** — Definitions that overlap or nest in the same file snapshot share one entry in `bodies`. Neighbors that only touch stay separate. If the two search passes saw different versions of a file, their bodies stay separate too.
- **Cut bodies** — `truncated` marks a body that ends early. Count its lines to see whether one definition in a shared body is complete, or read the definition’s range again.
- **References** — The matcher passes on the position it found, so a long line is cut around that match. If the first mention sits in a comment and a looser match in code was chosen, the snippet shows the code.
- **Omitted matches** — `omittedDefs` and `omittedRefs` include related and case-insensitive or substring matches that were found but left out. They do not estimate files that were not scanned.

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

From the repository root. The first benchmark uses the default files. The second shows how to supply your own paths relative to the package directory.

```sh
npm run bench -w packages/pi-code-map
npm run bench -w packages/pi-code-map -- src/core/outline.ts src/core/locate.ts
```

The current script uses `hashLen=4`. It checks five repository paths, skips missing defaults and falls back to the package README if none exist. Explicitly named files must exist. The banner says whether it loaded `ai-tokenizer` for exact `o200k_base` counts or estimated tokens by dividing the UTF-16 length by four and rounding up.

The script times `outlineFile` and counts the full anchored text, plain text, outline, and outline plus anchored slices. It selects the first two entries with `endLine - startLine` between 4 and 120 inclusive. If fewer qualify, the output shows how many were used. This run uses different inputs and settings from the historical table.
