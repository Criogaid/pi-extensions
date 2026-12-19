/** An open blockquote or list item around the current line. */
export type MdContainer =
  | { readonly kind: "bq" }
  | { readonly kind: "list"; readonly contentIndent: number; emptySoFar: boolean };

/** CommonMark blank lines and syntactic whitespace contain ONLY ASCII spaces/tabs (never U+00A0 NBSP). */
export const isMdBlank = (s: string): boolean => /^[ \t]*$/.test(s);

export function sameContainers(a: readonly MdContainer[], b: readonly MdContainer[]): boolean {
  return (
    a.length === b.length &&
    a.every((c, i) => {
      const other = b[i];
      if (c.kind === "bq") return other.kind === "bq";
      return other.kind === "list" && c.contentIndent === other.contentIndent;
    })
  );
}

/** Any content, including a child block, makes the open list items non-empty, so a later blank line keeps them open. */
export function markNonEmpty(containers: readonly MdContainer[]): void {
  for (const c of containers) if (c.kind === "list") c.emptySoFar = false;
}

export function leadingIndentCols(s: string, startCol = 0): number {
  let col = startCol;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col - startCol;
}

/**
 * Expand leading `[ \t]+` containing tabs into equivalent spaces ONLY when the total physical
 * indent at `startCol` is `< 4` columns (CommonMark §2.2), so nested block markers like `> \t# x`
 * or `> \t\`\`\`` are recognized without turning indented code blocks (`>= 4` cols) into markers.
 */
export function expandLeadingIndentIfUnder4(s: string, startCol: number): string {
  const m = /^[ \t]+/.exec(s);
  if (!m?.[0].includes("\t")) return s;
  const cols = leadingIndentCols(m[0], startCol);
  if (cols >= 4) return s;
  return " ".repeat(cols) + s.slice(m[0].length);
}

function stripIndentCols(s: string, cols: number, startCol = 0): string {
  let remaining = cols;
  let col = startCol;
  let idx = 0;
  while (idx < s.length && remaining > 0) {
    const ch = s[idx];
    if (ch === " ") {
      remaining -= 1;
      col += 1;
      idx++;
    } else if (ch === "\t") {
      const tabW = 4 - (col % 4);
      if (tabW <= remaining) {
        remaining -= tabW;
        col += tabW;
        idx++;
      } else {
        return " ".repeat(tabW - remaining) + s.slice(idx + 1);
      }
    } else {
      break;
    }
  }
  return s.slice(idx);
}

export function peelOneBlockquote(
  s: string,
  startCol = 0,
): { matched: boolean; rest: string; nextCol: number } {
  const m = /^ {0,3}>/.exec(s);
  if (!m) return { matched: false, rest: s, nextCol: startCol };
  const afterGtCol = startCol + m[0].length;
  let rest = s.slice(m[0].length);
  let nextCol = afterGtCol;
  if (rest.startsWith(" ")) {
    rest = rest.slice(1);
    nextCol = afterGtCol + 1;
  } else if (rest.startsWith("\t")) {
    const tabW = 4 - (afterGtCol % 4);
    rest = " ".repeat(tabW - 1) + rest.slice(1);
    nextCol = afterGtCol + 1;
  }
  return { matched: true, rest, nextCol };
}

/** Match `line` against an ordered stack of open `bq`/`list` containers, returning how many matched, remaining text, and physical column. */
export function matchStack(
  line: string,
  stack: readonly MdContainer[],
): { matched: number; rest: string; col: number } {
  let rest = line;
  let colOffset = 0;
  for (let k = 0; k < stack.length; k++) {
    const c = stack[k];
    if (c.kind === "bq") {
      const bq = peelOneBlockquote(expandLeadingIndentIfUnder4(rest, colOffset), colOffset);
      if (!bq.matched) return { matched: k, rest, col: colOffset };
      rest = bq.rest;
      colOffset = bq.nextCol;
    } else {
      if (isMdBlank(rest)) {
        // CommonMark §5.2: an empty list item closes on a blank line; otherwise keep checking deeper
        // containers so any nested empty list or nested blockquote still closes accurately.
        if (c.emptySoFar) return { matched: k, rest: "", col: colOffset };
        continue;
      }
      const lead = leadingIndentCols(rest, colOffset);
      if (lead < c.contentIndent) return { matched: k, rest, col: colOffset };
      rest = stripIndentCols(rest, c.contentIndent, colOffset);
      colOffset += c.contentIndent;
    }
  }
  return { matched: stack.length, rest, col: colOffset };
}
