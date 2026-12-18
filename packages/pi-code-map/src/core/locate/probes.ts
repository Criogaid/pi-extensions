import { decodeJsUnicodeEscapesWithMap, hasJsEscape } from "./js-escapes.ts";
import { stripCppBalancedTemplateArgs } from "./masking.ts";
import type { QualifiedLanguage } from "./qualified.ts";

const MAX_OPERATOR_TAIL_LINES = 16;
const MAX_OPERATOR_TAIL_CHARS = 2048;
const MIN_QUALIFIED_PREV_LINES = 8;

/** Text searched for matches on one source line, possibly joined with neighboring lines. */
export interface LineProbe {
  readonly text: string;
  /** Offset in `text` where the line itself starts; a match must end past it. */
  readonly lineStart: number;
  /** Offset in `text` where the line's own characters end; a match must start before it. */
  readonly lineEnd: number;
  /** Original column span of each character of the line, when decoding changed its length. */
  readonly columns: { readonly start: readonly number[]; readonly end: readonly number[] } | null;
}

/** Half-open `[start, end)` columns on one line. */
export type ColumnSpan = readonly [number, number];

/** Probe for a single line as it stands. JS identifier escapes are decoded. */
export function buildLineProbe(line: string, language: QualifiedLanguage | null): LineProbe {
  if (language === "js" && hasJsEscape(line)) {
    const { decoded, origStart, origEnd } = decodeJsUnicodeEscapesWithMap(line);
    return {
      text: decoded,
      lineStart: 0,
      lineEnd: decoded.length,
      columns: { start: origStart, end: origEnd },
    };
  }
  return { text: line, lineStart: 0, lineEnd: line.length, columns: null };
}

/**
 * Probe for a qualified reference that may begin on an earlier line of the same statement. `parts` is the number of
 * name segments in the query and bounds how far back the probe reaches.
 */
export function buildQualifiedProbe(
  maskedLines: readonly string[],
  lineIdx: number,
  parts: number,
  language: QualifiedLanguage,
): LineProbe {
  const current = buildLineProbe(maskedLines[lineIdx], language);
  const maxPrevLines = Math.max(MIN_QUALIFIED_PREV_LINES, parts * 2 + 2);
  const prevLines: string[] = [];
  let nonEmpty = 0;
  for (let k = lineIdx - 1; k >= 0 && nonEmpty < maxPrevLines; k--) {
    const { text } = buildLineProbe(maskedLines[k], language);
    prevLines.push(text);
    if (text.trim().length === 0) continue;
    nonEmpty++;
    if (/[;{}]/.test(text)) break;
  }
  const prefix = prevLines
    .reverse()
    .map((l) => `${l}\n`)
    .join("");
  return withTemplatesStripped(
    {
      ...current,
      text: prefix + current.text,
      lineStart: prefix.length,
      lineEnd: prefix.length + current.lineEnd,
    },
    language,
  );
}

/** Blank C++ template arguments, so `Box<int>::make` matches `Box::make` at the same offsets. */
export function withTemplatesStripped(probe: LineProbe, language: QualifiedLanguage): LineProbe {
  return language === "cpp" ? { ...probe, text: stripCppBalancedTemplateArgs(probe.text) } : probe;
}

/**
 * Build an operator probe starting at `maskedLines[startIdx]` (already lexically masked across the
 * full validated snapshot), keeping `startIdx`'s exact UTF-16 column offsets 1-for-1, honoring C++
 * Phase-2 backslash-newline splices (`operator\\\n int()`), and dynamically appending subsequent
 * non-empty code lines across any number of intervening blank/comment lines.
 */
export function buildOperatorProbe(maskedLines: readonly string[], startIdx: number): LineProbe {
  const isSpliced = (idx: number) =>
    idx + 1 < maskedLines.length && maskedLines[idx].endsWith("\\");
  const content = (idx: number) =>
    isSpliced(idx) ? maskedLines[idx].slice(0, -1) : maskedLines[idx];
  const head = content(startIdx);
  const probe = (text: string): LineProbe => ({
    text,
    lineStart: 0,
    lineEnd: head.length,
    columns: null,
  });
  // If a terminator (`;`, `{`, `}`) already appears after the last `operator` on `head`, no continuation needed.
  const lastOpIdx = head.search(/\boperator\b(?![\s\S]*\boperator\b)/);
  if (
    !isSpliced(startIdx) &&
    lastOpIdx !== -1 &&
    /[;{}]/.test(head.slice(lastOpIdx + "operator".length))
  ) {
    return probe(head);
  }
  let text = head;
  let nonEmpty = 0;
  for (let idx = startIdx + 1; idx < maskedLines.length; idx++) {
    // A C++ Phase-2 splice deletes `\<newline>` without inserting whitespace.
    const isContinuation = isSpliced(idx - 1);
    const trimmed = content(idx).trim();
    if (!isContinuation && trimmed.length === 0) continue;
    const piece = isContinuation ? content(idx) : ` ${trimmed}`;
    text += piece;
    if (trimmed.length > 0) nonEmpty++;
    if (isSpliced(idx)) continue;
    const tailChars = text.length - head.length;
    if (
      /[;{}]/.test(piece) ||
      nonEmpty >= MAX_OPERATOR_TAIL_LINES ||
      tailChars >= MAX_OPERATOR_TAIL_CHARS
    )
      break;
  }
  return probe(text);
}

/** Columns on the line of the span `[start, end)` of `probe.text`, or null when it overlaps a binding. */
function unboundColumns(
  probe: LineProbe,
  start: number,
  end: number,
  bindings: readonly ColumnSpan[],
): ColumnSpan | null {
  const from = Math.max(0, start - probe.lineStart);
  const to = end - probe.lineStart;
  const colStart = probe.columns?.start[from] ?? from;
  const colEnd = probe.columns?.end[to - 1] ?? to;
  return bindings.some(([bStart, bEnd]) => colStart < bEnd && bStart < colEnd)
    ? null
    : [colStart, colEnd];
}

/** Start columns where `re` (global) matches on the probed line outside `bindings`. */
export function collectOccurrences(
  re: RegExp,
  probe: LineProbe,
  bindings: readonly ColumnSpan[],
): number[] {
  return collectOccurrenceSpans(re, probe, bindings).map(([start]) => start);
}

/** Like `collectOccurrences`, with end columns. A match running onto the next line ends past the probed one. */
export function collectOccurrenceSpans(
  re: RegExp,
  probe: LineProbe,
  bindings: readonly ColumnSpan[],
): ColumnSpan[] {
  const spans: ColumnSpan[] = [];
  re.lastIndex = 0;
  for (
    let m = re.exec(probe.text);
    m !== null && m.index < probe.lineEnd;
    m = re.exec(probe.text)
  ) {
    const end = m.index + m[0].length;
    if (end <= probe.lineStart) continue;
    const span = unboundColumns(probe, m.index, end, bindings);
    if (span !== null) spans.push(span);
  }
  return spans;
}

/**
 * Columns where `needleLower` occurs in `probe.text.toLowerCase()` outside `bindings`. Lowercasing can change the
 * length (`İ` -> `i̇`) and depends on context (final sigma), so offsets are mapped back per code point.
 */
export function collectSubstringSpans(
  probe: LineProbe,
  needleLower: string,
  bindings: readonly ColumnSpan[],
): ColumnSpan[] {
  const lower = probe.text.toLowerCase();
  const starts: number[] = [];
  const ends: number[] = [];
  if (/[^\x00-\x7f]/.test(probe.text)) {
    let offset = 0;
    for (const ch of probe.text) {
      for (let k = ch.toLowerCase().length; k > 0; k--) {
        starts.push(offset);
        ends.push(offset + ch.length);
      }
      offset += ch.length;
    }
  }
  const spans: ColumnSpan[] = [];
  for (
    let at = lower.indexOf(needleLower);
    at !== -1;
    at = lower.indexOf(needleLower, at + needleLower.length)
  ) {
    const last = at + needleLower.length - 1;
    const span = unboundColumns(probe, starts[at] ?? at, ends[last] ?? last + 1, bindings);
    if (span !== null) spans.push(span);
  }
  return spans;
}
