# @criogaid/pi-code-map

Repo-scale structural symbol locator, Tree-sitter WASM + Markdown outline, and multi-file/symbol-anchored slice reader for [Pi](https://github.com/earendil-works/pi-coding-agent) (`>= 1.5.0`), producing `@criogaid/pi-hashline-edit`-compatible `LINE#HASH§` anchors on demand.

## Tools

| Tool | Purpose |
| --- | --- |
| `locate` | Single-pass ripgrep + cached Tree-sitter WASM search across the repository: returns ranked definitions with line spans and references grouped by enclosing symbol, with optional `readDefs: true` inline definition bodies (and `anchors: true` when editing). |
| `outline` | Batch symbol/heading outlines with exact line spans for files. A directory gives one row of top-level symbols per supported direct source file. Uses cached Tree-sitter WASM and Markdown parsing with a shared output budget. |
| `read_slice` | Read disjoint `symbols[]` and/or `ranges[]` from one file (`path`) or up to 12 files (`files[]`; omit `symbols`/`ranges` in a batch item to read the whole file). Add `bundle: "local"` to a TypeScript or JavaScript symbol read to include directly referenced same-file declarations. Pass `anchors: true` for exact `LINE#HASH§` edit anchors. |

`locate` 跳过超过 2 MiB 的文件。任何查询请求的定义或引用为空时，输出会提示这个上限，每次调用只提示一次。`path` 直接指定超限文件时，结果会报告文件名和字节数。

`glob` 只接受 `/` 作为路径分隔符。含 `\` 的条目会报错。用 `[[]` 匹配字面左方括号，例如 `[[]id[]].ts` 匹配 `[id].ts`。

`readDefs: true` 先为索引留出预算，再用剩余空间显示定义正文及省略提示。`details.omittedBodies` 统计完全没有显示源码的定义正文。部分显示的正文会标出恢复位置。

```ts
outline({ paths: ["src/auth"] })
read_slice({ path: "src/auth/login.ts", symbols: ["handleLogin"], bundle: "local", anchors: true })
```

目录大纲按文件名排序，只扫描直接子文件。默认每个文件显示最多六个顶层符号，一次最多扫描每个目录的 60 个受支持文件。`filter` 按符号名筛选，`maxDepth` 可以展开成员。

`bundle: "local"` 把依赖放在显式请求的切片后面，共用声明只显示一次。它按当前文件快照解析名称，取一层同文件依赖，包括引用的私有方法和字段。重载、声明合并和同名的值与类型会一并带上。请求的名称命中多个符号时，每个符号的依赖都会带上。批量调用时，将 `bundle` 写在需要随读依赖的 `files[]` 条目上。

`read_slice` 预览超长行时，会在预算容得下完整锚点和预览文本时显示带锚点的预览。空间不足时会给出截断提示。

在 Pi 卡片里，`read_slice` 和 `locate` 的定义正文会显示对齐的行号，并按文件类型高亮。每个文件块的共同缩进用 `›` 表示，锚点哈希留在工具返回文本里。展开卡片可查看完整结果。

## Codemode

直接调用保留文本正文。通过 `tools.*` 调用时，成功结果是带 `text` 的对象，`text` 与直接调用的正文相同。原来调用 `text(result)` 来展示正文的脚本改用 `text(result.text)`。

| 工具 | `text` 以外的字段 |
| --- | --- |
| `locate` | `totalDefs`、`totalRefs`、`omittedBodies`、`candidateFiles`、`truncated`。计数来自本次扫描，也包含受显示预算限制而省略的命中。 |
| `outline` | `files`（请求的路径数）、`succeeded`（成功生成大纲的路径数）。 |
| `read_slice` | `files`、`slices`（解析出的切片数）、`truncated`。`files` 按请求顺序排列，单文件调用也返回一个元素。 |

`read_slice` 的成功文件条目包含 `ok: true`、`path`、`totalLines`、`shownRanges`、`missingSymbols` 和 `truncated`。`shownRanges` 按输出顺序给出正文实际包含的起止行，两端都计入，超长行预览也计入。批量调用中失败的文件条目含 `ok: false`、`path` 和 `error`。整个调用失败时，脚本会收到包含原有错误文本的异常。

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
- **Strict Hashline compatibility**: snapshots effective `hashlineEdit.hashLen` per workspace on `session_start` (with zero startup subprocess overhead), rejects invalid UTF-8 and NUL bytes, and matches Hashline's FNV-1a Crockford base32 anchors byte-for-byte.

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

## Try it

```bash
pi -e E:\Github\pi-token-diet\packages\pi-code-map
```

## Verification

```bash
npm run build
npm test
npm run bench
```
