# @criogaid/pi-shell-distill

English · [简体中文](README.zh-CN.md)

Deterministic `tool_result` output distiller and contract-safe `codemode` envelope unwrapper for [Pi](https://github.com/earendil-works/pi) (`>= 1.5.0`).

## Installation

Once published on npm, install with the following command. Until then, use the local installation below.

```sh
pi install npm:@criogaid/pi-shell-distill
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-shell-distill
```

## Usage

1. **Direct `bash` / `powershell` & Action Fusion `then_run` distillation** (zero command rewriting, Windows/PowerShell-safe):
   - Strips ANSI escape sequences and collapses `\r` progress overwrites (preserving error-bearing CR segments and spilling a raw backup whenever `\r` overwrites discard lines).
   - Preserves byte-exact CRLF/CR endings on `git diff` / `git show` outputs (detecting diffs before terminal CRLF normalization) so under-budget patches stay `git apply`-valid even with `core.autocrlf=false`.
   - Collapses Ninja/CMake/Cargo/Docker build progress spam while keeping warnings and errors.
   - Inside confirmed test runs, deduplicates repeating non-error structured JSON request logs and repeating timestamped `log.Printf` floods. Preserves every test failure, assertion, `ERROR` record, numeric HTTP status of 400 or higher at the top level or in an `attributes`, `attrs`, or `fields` map, and `go test -json` protocol event.
   - Compresses verbose passing test runner lines (`go test`, `vitest`, `jest`, `pytest`, `node --test`), including indented Go subtest passes in successful runs. Commands and pipelines that only read or search files (such as `gc x.log | select -First 100`) skip test-run detection. When a run is cut off, keeps each Go test without a result and the last 5 passing tests. Each Go package that times out keeps its own last 5 passing tests.
   - Folds oversized `git diff` / `git show` (> 8 KiB) into file stats + budgeted hunks (deprioritizing lockfiles/minified files and skipping oversized hunks so smaller hunks still fit) and oversized search output (> 10 KiB) into per-file match counts + balanced previews. Search folding requires every line to have the form `path:line:content` and skips commands and pipelines that only read files, as well as output with context lines, error messages, or compiler or linter diagnostics.
   - Caps ultra-wide non-diagnostic single lines (> 2,000 chars) while preserving head/tail context and keeping severe error/diagnostic lines intact up to a high safety ceiling.
   - Preserves original raw output in a temp file (`os.tmpdir()/pi-shell-distill/`, mode `0700`/`0600` on POSIX; Windows inherits `%TEMP%` ACLs) with automatic retention pruning (7 days / 200 files / 50 MiB) and one shared spill file per `codemode` call before committing any lossy transform, while keeping `structuredContent` untouched.
2. **Nested `codemode` safety (at any call depth)**:
   - Leaves nested `bash`/`powershell` calls inside `codemode` (including `codemode → edit(then_run) → bash`) untouched so QuickJS scripts receive exact raw `res.output` for `JSON.parse`/regex parsing. When a nested command reads or searches files, the enclosing result unwraps embedded shell output without folding it.
3. **Strict contract-only top-level `codemode` unwrapping & spill recovery** (enabled by default; set `unwrapCodemode: false` to disable):
   - Strictly unwraps ONLY known Pi / Hashline / `Promise.allSettled` contracts (`{status:"fulfilled", value}`, Hashline `read`/`grep` `{text, ...}`, Pi shell `{output, exit_code, ...}`, simple labeled wrappers, plain multiline strings, and homogeneous arrays of those) into clean raw text, eliminating JSON `\n`/`\"`/`\t` escape bloat.
   - Leaves arbitrary custom JSON objects, mixed arrays, duplicate-key objects, payloads containing numeric literals whose value changes during JSON parse/render (such as unsafe >53-bit integers, precision-loss decimals, overflow/underflow exponents, or signed `-0`), and ambiguous bare wrappers 100% verbatim JSON.
   - Preserves the original JSON for arrays when a value contains `---` followed by a rendered item header such as `[path=...]`, `[1]`, or `[1 rejected]`. Plain `---` lines can still unwrap.
   - Distills confirmed embedded shell/build/test/diff outputs with verified backup spilling (one spill file per call).
   - Recovers from Pi's `details.fullOutputPath` when JSON-escaped output hits truncation. Delivers the complete recovered result when it fits `maxCodemodeChars` and any explicit `// @options: {"max_output_tokens": N}` limit, including all notices. The token check uses the UTF-8 byte count as an upper bound. If either limit is exceeded, returns Pi's original preview verbatim and writes no backup.
4. **Live telemetry**:
   - Run `/distill-stats` in Pi to inspect session savings by tool.

## Optional configuration

Use `~/.pi/agent/extensions/pi-shell-distill/config.json` for user settings. If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Only trusted projects can use `<project>/.pi/extensions/pi-shell-distill/config.json`. Put the settings directly in the root JSON object.

Upgrades automatically migrate the `shellDistill` key in user or project `settings.json`. A valid new configuration takes precedence in the same scope. Automatic cleanup of the old settings happens only after verification.

The project file replaces the entire user configuration. Use `{}` to restore defaults.

```json
{
  "enabled": true,
  "unwrapCodemode": true,
  "maxDiffChars": 8192,
  "maxGrepChars": 10240,
  "maxLineChars": 2000,
  "maxCodemodeChars": 38000
}
```

## Verification

```bash
# Run in the package directory
npm run build
npm test
npm run bench:replay
```
