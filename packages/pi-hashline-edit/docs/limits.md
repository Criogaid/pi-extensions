# Hashline output and write limits

English · [简体中文](limits.zh-CN.md)

The direct call and CodeMode formats below are unreleased.

## Output budgets

Hashline uses the model’s declared context capacity as a sizing hint. It counts one byte per token up to 4 MiB, then allocates a quarter to anchored `read` rows and an eighth to `grep` payloads, with a 512-byte floor for each. These are byte limits, independent of how much conversation history is left.

| Context window | Read | Grep |
| --- | ---: | ---: |
| 384,000 tokens | 93.8 KiB | 46.9 KiB |
| Unknown | 64 KiB | 50 KiB |

[`read.maxKiB`](../README.md#configuration) overrides the read cap. See [budget definitions](../src/pi/budgets.ts). Hashline uses the same source data for direct calls and CodeMode, but budgets each result separately in UTF-8 bytes. Scripts may get more complete records. Input, file size and scan limits still apply. Use the continuation and truncation fields from the result you received.

## Reading pages

**Direct calls.** A plain `read` of the first two lines of a three-line file looks like this.

```text
[read 1-2/3 nextOffset=3]
One
Two
```

A page starting mid-file shows its range and total even if it reaches the end. Only pages with more lines include `nextOffset`. Reaching `limit` is normal pagination. A byte cutoff adds `outputLimit`. All hints stay on the first line.

An empty file shows `[read 0 lines]`. A single blank line shows `[read 1-1/1 whitespace only]` followed by the newline. Hashline also adds a header for whitespace-only pages, the placeholder `(no tool output)` and text starting like a header or error receipt, including JSON with `"error"` first. It checks past leading whitespace and a BOM but keeps both in the body. Only the outermost header belongs to Hashline.

**CodeMode.** For UTF-8 text read by Hashline, `anchors: false` preserves the BOM, blank lines, mixed CRLF and LF, lone CR and the presence or absence of a final newline. Concatenate successive `text` values without adding separators. Pi’s native fallback for NUL files can include its own paging hints, so exclude `nativeRead: true` results from this rule.

With `anchors: true`, each `[anchor, content]` pair keeps the original characters except the line terminator. Empty files give `{ text: "" }` or `{ lines: [] }`.

- Set `offset` to `nextOffset`, the first undelivered line (1-based). Pages have no `revision`. Concatenation is reliable only while the file stays unchanged.
- A byte cutoff sets `truncated: true` in scripts. Reaching `limit` alone does not.
- If even the first line cannot fit, both formats report `lineTooLong` and omit `nextOffset`. Raise the read cap if possible. Skipping ahead would lose that line.

## Search coverage

Directory searches respect ignore rules except for files and directories matched by a positive glob. They skip `.git` and linked directories even below a named directory. To search an ignored file or a skipped directory, put that path itself in `path`. Files containing NUL are skipped. Invalid UTF-8 gets plain previews without edit anchors.

With `anchors: true` and `context: 1`, a direct [`grep`](../README.md#grep) for `Button` shows the match between two context lines.

```text
View.xaml · 1 match
1#38MM¦<Grid>
2#KYKZ§  <Button Content="Save" />
3#6G81¦</Grid>
```

The corresponding CodeMode result lets you pass `files[0].lines[1][0]` directly to `edit`.

```json
{
  "files": [{
    "path": "View.xaml",
    "lines": [
      ["1#38MM", "<Grid>"],
      ["2#KYKZ", "  <Button Content=\"Save\" />"],
      ["3#6G81", "</Grid>"]
    ],
    "matchIndices": [1]
  }]
}
```

Each file lists rows once in source order. Matches take precedence over overlapping context. Rows are `[anchor, content]` or `[line, content]` with a 1-based line number. Both index arrays refer to the returned rows of that file, starting at 0.

- `matchIndices` lists hits. If omitted, all rows match. An empty array means only context made it into this result.
- `previewIndices` marks shortened rows. Even with anchors enabled, previews use a numeric line number and have no hash. Read the full line before replacing it.

Direct calls identify which limits were reached. In CodeMode, count hits and matching files from the arrays for a complete search. For incomplete results, `matchedLines` and `matchedFiles` count known hits only. A preview alone does not trigger these counts.

- `missing` and `omittedMissing` identify missing paths and count omitted entries. `invalidUtf8` and `diagnostics` flag input or search problems.
- `matchLimit` gives the match count limit. `scanLimit` gives the scan cap in bytes as an integer. Neither tells you what lies outside the scanned scope. Narrow `path` or `glob` to check what was missed.
- `truncated: true` means the output budget omitted records. Raising `limit` cannot increase that budget. Reduce context or narrow the search.
- `literalPipe` warns that `|` in a literal pattern matches the pipe character. To find either name, pass `"pattern": ["foo", "bar"]`.

Search accepts lines up to 64 × 1024² UTF-16 code units and runs up to four workers with a 512 MiB old-generation heap limit each (`src/pi/grep-search.ts`). A fallback scan of the entire scope stops queuing files at 256 MiB (`grep-candidates.ts`). Each ripgrep record is limited to 16 MiB (`rg-process.ts`).

## Write outcomes

On a direct call, the first block is a compact JSON receipt. Failure receipts start with `error` and include a message and any known write status. `Command output:` appears only when the command produces text or attachments. Here the command printed its own JSON and exited with code 7. The write succeeded.

```text
{"publication":"PUBLISHED","then_run":{"status":"failed"}}
Command output:
{"publication":"NOT_PUBLISHED"}

Command exited with code 7
```

Check `publication` even if Hashline reports an error after writing.

- `PUBLISHED` confirms the write. Do not repeat it. A later command can still change or delete the file.
- `NOT_PUBLISHED` can mean the content was identical. Check `error` to tell whether the call failed.
- For `UNKNOWN` or no trustworthy result, read back the file. Retry only if the change is missing.

`freshness` describes a later observation of the file (`unchanged`, `changed`, `missing` or `unknown`). A failed observation may include `freshnessError`.

Check `then_run.status` separately (`succeeded`, `failed`, `timeout`, `cancelled` or `skipped`) along with any Bash output and exit information. A nonzero exit alone does not set a top-level `error`. A skipped command never started. A cancelled one may have run. Check for side effects before retrying.

## Anchor recovery

For `ANCHOR_MISMATCH`, use `field`, `action` and `cited` to trace each entry in `failures` to the original step. Direct calls may show anchored rows and `next` instructions. In CodeMode, recovery fields preserve original characters, including lone CR.

- `shifted` gives a `candidate` anchor and, when available, raw `content`. For `ambiguous`, compare `candidates` before choosing.
- For `unresolved`, `observed` is the current `[anchor, content]` pair when available. `notShown` explains missing content or an absent observation.
- `candidateNeighborhoods` is an array of groups shaped like `{ lines: string, rows: [string, string][] }`. Each group labels a range such as `"2-4"`. Every row is a complete `[anchor, content]` pair.

Check `omittedFailures`, `omittedCandidates` and `omittedNeighborhoodRows` for missing evidence. [Confirm the target](../README.md#recover-a-moved-line) or read it again before retrying.
