# Hashline output and write limits

English · [简体中文](limits.zh-CN.md)

## Output budgets

Hashline uses the model’s declared context capacity as a sizing hint. It counts one byte per token up to 4 MiB, then allocates a quarter to anchored `read` rows and an eighth to `grep` payloads, with a 512-byte floor for each. These are byte limits, independent of how much conversation history is left.

| Context window | Read | Grep |
| --- | ---: | ---: |
| 384,000 tokens | 93.8 KiB | 46.9 KiB |
| Unknown | 64 KiB | 50 KiB |

[`read.maxKiB`](../README.md#configuration) overrides the read cap. If a page stops early, use `nextOffset` as the next `offset`. A long line may need a larger cap. See [budget definitions](../src/pi/budgets.ts).

## Search coverage

Directory searches respect ignore rules except for files and directories matched by a positive glob. They skip `.git` and linked directories even below a named directory. To search an ignored file or a skipped directory, put that path itself in `path`. Files containing NUL are skipped. Invalid UTF-8 gets plain previews without edit anchors.

Check these fields in the [`grep` result](../README.md#grep) before widening a search.

- `missing` and `omittedMissing` identify missing paths and count omitted entries. `invalidUtf8` and `diagnostics` flag input or search problems.
- `matchLimit` means the search reached the requested match count. `scanLimit` means it could only search part of the scope. Narrow `path` or `glob` to check what was missed.
- `outputLimit` and `linePreviewLimit` flag shortened output. Reduce context or read the relevant lines directly.
- `literalPipe` warns that `|` in a literal pattern matches the pipe character. To find either name, pass `"pattern": ["foo", "bar"]`.

Search accepts lines up to 64 × 1024² UTF-16 code units and runs up to four workers with a 512 MiB old-generation heap limit each (`src/pi/grep-search.ts`). A fallback scan of the entire scope stops queuing files at 256 MiB (`grep-candidates.ts`). Each ripgrep record is limited to 16 MiB (`rg-process.ts`).

## Write outcomes

`publication` describes the write. `freshness` describes a later observation of the file (`unchanged`, `changed`, `missing` or `unknown`). A failed observation may include `freshnessError`. If the current contents are uncertain, read the file before editing again.

`then_run.status` can be `succeeded`, `failed`, `timeout`, `cancelled` or `skipped`. A skipped command never started. A cancelled one may have run. Check for side effects before retrying. The checkout defines script results in `src/pi/report-schema.ts` and the 64-step limit in `src/pi/edit-tool.ts`.

See [how to recover a moved line](../README.md#recover-a-moved-line) for an example of checking a candidate before retrying.
