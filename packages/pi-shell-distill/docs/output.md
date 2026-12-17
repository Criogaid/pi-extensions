# Output and recovery rules

English · [简体中文](output.zh-CN.md)

The thresholds below use the [default configuration](../README.md#configuration).

## Terminal output

- The extension strips ANSI escapes and collapses progress lines overwritten by `\r`. It keeps segments that report errors and backs up the original before discarding overwritten lines.
- Repeated Ninja, CMake, Cargo and Docker progress lines collapse while warnings and errors stay visible.
- Ordinary lines over 2,000 characters retain their beginning and end. Severe errors and diagnostics have a higher safety limit.

## Test results

The extension condenses passing results from `go test`, Vitest, Jest, pytest and `node --test`, including indented Go subtests in successful runs. Commands and pipelines that only read or search files, such as `gc x.log | select -First 100`, skip test detection.

If a Go run stops early, the summary keeps every test without a result and the last five passing tests. Each package that times out keeps its own last five passes.

During confirmed test runs, the extension deduplicates repeated structured JSON request logs and timestamped `log.Printf` lines. It keeps test failures, assertions, `ERROR` records, `go test -json` events and numeric HTTP statuses of 400 or higher at the top level or in `attributes`, `attrs` or `fields`.

## Git diffs and search previews

The extension detects `git diff` and `git show` output before normalizing terminal line endings. Patches within budget retain their CRLF and CR bytes so `git apply` can use them even with `core.autocrlf=false`.

Above 8,192 characters, the diff preview shows file statistics and selected hunks. Lockfiles and minified files get lower priority. The preview skips hunks too large to fit so smaller ones still have room.

Above 10,240 characters, search previews show match counts and distribute space across files. Every line must match `path:line:content`. File-reading pipelines, context lines, errors and compiler or linter diagnostics prevent folding.

## Nested calls

At any nesting depth, `bash` and `powershell` inside `codemode` deliver the original `res.output` to QuickJS for `JSON.parse` or regex matching. This includes `codemode → edit(then_run) → bash`. When a nested command reads or searches files, the outer result can unwrap the shell output without folding it.

## Top-level `codemode` results

Set `unwrapCodemode` to `false` to disable unwrapping.

- The extension removes JSON escapes such as `\n`, `\"` and `\t` only for recognized shapes. These include `Promise.allSettled` entries like `{status:"fulfilled", value}`, Hashline `read` and `grep` results with `{text, ...}`, Pi shell results with `{output, exit_code, ...}`, simple labeled wrappers, multiline strings and homogeneous arrays of these values.
- Custom objects, mixed arrays, duplicate keys and ambiguous wrappers stay intact. So do numbers that would change during parsing or rendering, including unsafe integers beyond 53 bits, lossy decimals, overflowing or underflowing exponents and signed `-0`.
- An array stays in JSON if a value contains `---` followed by a rendered header such as `[path=...]`, `[1]` or `[1 rejected]`. A plain `---` line is safe.
- Recognized shell, build, test and diff output can be condensed after backup verification. All items in one call share a backup.
- If JSON escaping causes truncation, the extension attempts recovery from Pi's `details.fullOutputPath`. The complete recovered result, including notices, must fit `maxCodemodeChars` and any explicit `// @options: {"max_output_tokens": N}` limit. The token check uses the UTF-8 byte count as an upper bound. If either limit is exceeded, Pi's preview stays intact and the extension writes no backup.

## Raw backups

Before a lossy change, the extension preserves the original in a temporary file. Files under `os.tmpdir()/pi-shell-distill/` use directory mode `0700` and file mode `0600` on POSIX. Windows inherits the access controls of `%TEMP%`. Cleanup limits are seven days, 200 files and 50 MiB. Each `codemode` call shares one file across its results. The extension leaves `structuredContent` intact.
