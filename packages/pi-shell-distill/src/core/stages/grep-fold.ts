import { COMPILER_DIAG_LINE_RE, TIMESTAMP_LOG_RE } from "../line-signals.ts";
import { sliceHeadSafe } from "../text.ts";

/** `path:line:content`; only a drive letter may put a colon inside the path. */
const GREP_RECORD_RE = /^((?:[A-Za-z]:(?=[\\/]))?[^\s:][^:]*):([1-9]\d*):(.*)$/;
const MIN_GREP_FOLD_LINES = 30;
const MIN_GREP_FOLD_MATCHES = 25;
const MAX_GREP_LISTED_FILES = 40;
const MAX_GREP_PREVIEW_CHARS = 220;

interface GrepRecord {
  readonly file: string;
  readonly lineNo: string;
  readonly content: string;
}

/**
 * Parse output that consists only of `path:line:content` records. Returns null when any line has another shape or
 * looks like a diagnostic (`path:line:column:` or a compiler message), so linter and build errors stay complete.
 */
function parseGrepRecords(lines: readonly string[]): GrepRecord[] | null {
  const records: GrepRecord[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (line.trim() === "") continue;
    const m = GREP_RECORD_RE.exec(line);
    if (!m || COMPILER_DIAG_LINE_RE.test(line) || TIMESTAMP_LOG_RE.test(line)) return null;
    const [, file, lineNo, content] = m;
    // Digits alone are a line number or an hour, not a path.
    if (/^\d+$/.test(file) || /^[1-9]\d*:/.test(content)) return null;
    // One search prints each line once, while log lines of one minute repeat their `HH:MM:` prefix.
    const key = `${file}:${lineNo}`;
    if (seen.has(key)) return null;
    seen.add(key);
    records.push({ file, lineNo, content });
  }
  return records;
}

/**
 * Fold oversized search output into match counts per file and a balanced preview. The decision depends on the output
 * alone: anything that is not entirely `path:line:content` (context lines, error messages, output of other commands)
 * stays verbatim.
 */
export function foldLargeGrepOutput(lines: readonly string[], maxGrepChars: number): string | null {
  const rawLen = lines.reduce((acc, l) => acc + l.length + 1, 0);
  if (rawLen <= maxGrepChars || lines.length < MIN_GREP_FOLD_LINES) return null;
  const records = parseGrepRecords(lines);
  if (!records || records.length < MIN_GREP_FOLD_MATCHES) return null;

  const countByFile = new Map<string, number>();
  for (const { file } of records) countByFile.set(file, (countByFile.get(file) ?? 0) + 1);

  const total = records.length;
  const footer = (shown: number) =>
    `[... showing ${shown}/${total} matches within ${maxGrepChars}c budget]`;
  const contentLimit = Math.max(0, maxGrepChars - footer(total).length - 4);

  const summary = [
    `[grep summary: ${total} matches across ${countByFile.size} file${countByFile.size === 1 ? "" : "s"}]`,
  ];
  const statsBudget = Math.max(summary[0].length, Math.floor(contentLimit * 0.55));
  let statsLen = summary[0].length;
  let listed = 0;
  for (const [file, count] of countByFile) {
    const statLine = `  ${file} (${count})`;
    const rest = countByFile.size - listed - 1;
    const moreReserve = rest > 0 ? `\n  ... and ${rest} more files`.length : 0;
    if (
      listed >= MAX_GREP_LISTED_FILES ||
      statsLen + 1 + statLine.length + moreReserve > statsBudget
    )
      break;
    summary.push(statLine);
    statsLen += 1 + statLine.length;
    listed++;
  }
  if (listed < countByFile.size) {
    const moreLine = `  ... and ${countByFile.size - listed} more files`;
    if (statsLen + 1 + moreLine.length <= contentLimit) summary.push(moreLine);
  }

  const blocks = [summary.join("\n")];
  let used = blocks[0].length + 2;
  let shown = 0;
  const shownByFile = new Map<string, number>();
  const maxPerFile = countByFile.size > 10 ? 5 : 12;
  for (let start = 0, end = 0; start < total; start = end) {
    const { file } = records[start];
    while (end < total && records[end].file === file) end++;
    const already = shownByFile.get(file) ?? 0;
    const block = [`--- ${file} ---`];
    let blockLen = block[0].length;
    for (const { lineNo, content } of records.slice(
      start,
      Math.min(end, start + maxPerFile - already),
    )) {
      const preview = `${lineNo}:${content.length > MAX_GREP_PREVIEW_CHARS ? `${sliceHeadSafe(content, MAX_GREP_PREVIEW_CHARS)}...` : content}`;
      if (blockLen + 1 + preview.length > contentLimit - used - 2) break;
      block.push(preview);
      blockLen += 1 + preview.length;
    }
    const added = block.length - 1;
    if (added === 0) continue;
    blocks.push(block.join("\n"));
    used += blockLen + 2;
    shown += added;
    shownByFile.set(file, already + added);
  }
  if (shown === total) return null;

  blocks.push(footer(shown));
  const folded = blocks.join("\n\n");
  return folded.length > maxGrepChars
    ? `${sliceHeadSafe(folded, Math.max(0, maxGrepChars - 1))}…`
    : folded;
}
