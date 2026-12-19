import { isMdBlank } from "./containers.ts";

/** A link destination: `<...>` up to the first unescaped `>`, or everything before a space or tab. */
const ANGLE_DESTINATION_RE = /^<(?:\\[\s\S]|[^\\<>\r])*>/;

function isBareDestination(text: string): boolean {
  // CommonMark forbids ASCII control characters here.
  if (text.length === 0 || /[\x00-\x20\x7f]/.test(text)) return false;
  let parens = 0;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (c === "\\" && k + 1 < text.length) k++;
    else if (c === "(") parens++;
    else if (c === ")" && --parens < 0) return false;
  }
  return parens === 0;
}

function destinationLength(text: string): number | null {
  if (text.startsWith("<")) return ANGLE_DESTINATION_RE.exec(text)?.[0].length ?? null;
  const space = text.search(/[ \t]/);
  const length = space === -1 ? text.length : space;
  return isBareDestination(text.slice(0, length)) ? length : null;
}

const TITLE_CLOSERS: Readonly<Record<string, string>> = { '"': '"', "'": "'", "(": ")" };

/** Index of the line after a title that starts in `startText` and may span lines, or null when there is none. */
function lineAfterTitle(
  lines: readonly string[],
  startText: string,
  startLine: number,
): number | null {
  const text = startText.replace(/^[ \t]+/, "");
  const close = TITLE_CLOSERS[text[0]];
  if (close === undefined) return null;
  let lineIdx = startLine;
  let cur = text.slice(1);
  while (true) {
    for (let k = 0; k < cur.length; k++) {
      const ch = cur[k];
      if (ch === "\\" && k + 1 < cur.length) {
        k++;
        continue;
      }
      if (close === ")" && ch === "(") return null;
      // Only spaces and tabs may follow the closing delimiter.
      if (ch === close) return isMdBlank(cur.slice(k + 1)) ? lineIdx + 1 : null;
    }
    lineIdx++;
    if (lineIdx >= lines.length || isMdBlank(lines[lineIdx])) return null;
    cur = lines[lineIdx];
  }
}

/** Parse `[label]:` from line `start`, where the label may span lines. */
function parseLabel(
  lines: readonly string[],
  start: number,
): { readonly lineIdx: number; readonly afterColon: string } | null {
  // The first line of a paragraph has fewer than 4 leading spaces, while the lines after it may have more.
  const open = (start === 0 ? /^ {0,3}\[([\s\S]*)$/ : /^[ \t]*\[([\s\S]*)$/).exec(lines[start]);
  if (!open) return null;
  let lineIdx = start;
  let cur = open[1];
  let chars = 0;
  let hasText = false;
  while (true) {
    for (let k = 0; k < cur.length; k++) {
      const ch = cur[k];
      if (ch === "\\" && k + 1 < cur.length) {
        hasText = true;
        chars += 2;
        k += (cur.codePointAt(k + 1) ?? 0) > 0xffff ? 2 : 1;
        continue;
      }
      if (ch === "[") return null;
      if (ch === "]") {
        const isLabel = cur[k + 1] === ":" && hasText && chars <= 999;
        return isLabel ? { lineIdx, afterColon: cur.slice(k + 2) } : null;
      }
      // A label needs a character other than Unicode whitespace (`Zs`, tab, LF, FF, CR). U+FEFF counts as text.
      if (!/^[\t\n\f\r\p{Zs}]$/u.test(ch)) hasText = true;
      chars++;
      if ((cur.codePointAt(k) ?? 0) > 0xffff) k++;
    }
    lineIdx++;
    if (chars > 999 || lineIdx >= lines.length || isMdBlank(lines[lineIdx])) return null;
    chars++; // newline
    cur = lines[lineIdx];
  }
}

/** Index of the line after the definition that starts at `start`, or null when none does. */
function lineAfterDefinition(lines: readonly string[], start: number): number | null {
  const label = parseLabel(lines, start);
  if (!label) return null;
  let { lineIdx } = label;
  let rest = label.afterColon.replace(/^[ \t]+/, "");
  if (rest.length === 0) {
    lineIdx++;
    if (lineIdx >= lines.length) return null;
    rest = lines[lineIdx].replace(/^[ \t]+/, "");
  }
  const length = destinationLength(rest);
  if (length === null) return null;
  const afterDestination = rest.slice(length);
  if (!isMdBlank(afterDestination)) {
    // A title on the same line must be separated by whitespace.
    return /^[ \t]/.test(afterDestination)
      ? lineAfterTitle(lines, afterDestination, lineIdx)
      : null;
  }
  const next = lineIdx + 1;
  return next < lines.length ? (lineAfterTitle(lines, lines[next], next) ?? next) : next;
}

/** Number of leading paragraph lines that are CommonMark §4.7 link reference definitions (`[label]: dest [title]`). */
export function countLinkRefLines(lines: readonly string[]): number {
  let count = 0;
  while (count < lines.length) {
    const next = lineAfterDefinition(lines, count);
    if (next === null) break;
    count = next;
  }
  return count;
}
