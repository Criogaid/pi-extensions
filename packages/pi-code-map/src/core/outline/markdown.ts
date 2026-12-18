import { splitLines } from "../lines.ts";
import { clampChars } from "../text.ts";
import { MAX_SIGNATURE_CHARS } from "./signature.ts";
import type { FileOutline, OutlineEntry } from "./types.ts";

/** CommonMark §6.6 raw HTML open tag (including valid quoted attributes) and close tag patterns. */
const CM_HTML_OPEN_TAG_RE =
  /^<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>/;

const CM_HTML_CLOSE_TAG_RE = /^<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>/;

/**
 * Mask closed inline HTML comments (`<!-- ... -->`) within a single CommonMark inline context
 * (one paragraph, one ATX heading, or the tail after a closing `-->`), respecting backslash
 * escapes and exact-run inline backtick code spans.
 */
function maskInlineMdHtmlComments(text: string): string {
  const n = text.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < n && text[i + 1] !== "\n" && text[i + 1] !== "\r") {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = i;
      while (run < n && text[run] === "`") run++;
      const tickCount = run - i;
      let j = run;
      let closed = false;
      while (j < n) {
        if (text[j] === "`") {
          let closeRun = j;
          while (closeRun < n && text[closeRun] === "`") closeRun++;
          if (closeRun - j === tickCount) {
            out += text.slice(i, closeRun);
            i = closeRun;
            closed = true;
            break;
          }
          j = closeRun;
          continue;
        }
        j++;
      }
      if (!closed) {
        out += text.slice(i, run);
        i = run;
      }
      continue;
    }
    if (ch === "<") {
      if (text.startsWith("<!--", i)) {
        const closeIdx = text.indexOf("-->", i + 4);
        if (closeIdx !== -1) {
          const end = closeIdx + 3;
          for (let k = i; k < end; k++) {
            const c = text[k];
            out += c === "\r" || c === "\n" ? c : " ";
          }
          i = end;
          continue;
        }
      } else {
        // Match only valid CommonMark §6.6 HTML open/close tags so `<a title="<!-- sym -->">` stays
        // verbatim while an incomplete `<a <!-- TargetSymbol -->` never swallows the following comment.
        const slice = text.slice(i);
        const tagM = CM_HTML_OPEN_TAG_RE.exec(slice) ?? CM_HTML_CLOSE_TAG_RE.exec(slice);
        if (tagM) {
          out += tagM[0];
          i += tagM[0].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * CommonMark-compliant ATX Markdown heading outliner:
 * - tracks ordered container nesting (`blockquote` + `list` items) for fences, HTML blocks, and headings
 * - respects CommonMark list indentation (>=5 spaces starts indented code) and paragraph interruption (`2.` cannot interrupt)
 * - tracks CommonMark HTML blocks (types 1–7, e.g. `<pre>...</pre>`, `<!--...-->`, `<div>...`)
 * - allows 0-3 leading spaces on ATX headings
 * - strips optional closing `#` sequence ONLY when preceded by whitespace (preserving `## C#`)
 * - treats empty ATX headings (`#`) as section boundaries without emitting nameless entries
 * - ignores a leading UTF-8 BOM on line 1 for syntax detection without mutating raw lines
 */
function parseMarkdownDocument(
  path: string,
  source: string,
  maxDepth: number,
  collectMaskedLines: boolean,
): { outline: FileOutline; maskedLines?: string[] } {
  type MdContainer =
    | { readonly kind: "bq" }
    | { readonly kind: "list"; readonly contentIndent: number; emptySoFar: boolean };

  const lines = splitLines(source);
  const outLines = collectMaskedLines ? [...lines] : null;
  const rawHeadings: Array<{ level: number; text: string; startLine: number; empty: boolean }> = [];
  let fenceChar = "";
  let fenceLen = 0;
  let fenceContainers: MdContainer[] = [];
  let htmlEndRe: RegExp | null = null;
  let htmlEndsOnBlank = false;
  let htmlIsCommentBlock = false;
  let inRawHtmlComment = false;
  let inRawHtmlTag = false;
  let inRawHtmlTagQuote: '"' | "'" | null = null;
  let htmlContainers: MdContainer[] = [];
  let containers: MdContainer[] = [];
  let inParagraph = false;
  let paraLines: string[] = [];
  let paraLineIndices: number[] = [];
  let paraStartLine = 0;
  let paraContainers: MdContainer[] = [];
  const resetParagraph = () => {
    if (outLines && paraLines.length > 0) {
      const maskedPara = maskInlineMdHtmlComments(paraLines.join("\n")).split("\n");
      for (let k = 0; k < paraLineIndices.length; k++) {
        outLines[paraLineIndices[k]] = maskedPara[k];
      }
    }
    inParagraph = false;
    paraLines = [];
    paraLineIndices = [];
    paraStartLine = 0;
    paraContainers = [];
  };
  const sameContainers = (a: readonly MdContainer[], b: readonly MdContainer[]): boolean =>
    a.length === b.length &&
    a.every((c, idx) => {
      const other = b[idx];
      if (c.kind === "bq") return other.kind === "bq";
      return other.kind === "list" && c.contentIndent === other.contentIndent;
    });

  const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const HTML_TYPE1_START_RE = /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
  const HTML_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
  // CommonMark §4.6 type 6: block tag name must be followed by ASCII space/tab, `>`, `/>`, or end-of-line (never `<div/foo` or `<div\u00a0x`).
  const HTML_TYPE6_START_RE =
    /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/?>|$)/i;
  const HTML_TYPE7_START_RE =
    /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
  // CommonMark blank lines and syntactic whitespace contain ONLY ASCII spaces/tabs (never U+00A0 NBSP).
  const isMdBlank = (s: string): boolean => /^[ \t]*$/.test(s);
  const trimMdSpaces = (s: string): string => s.replace(/^[ \t]+|[ \t]+$/g, "");
  const trimMdStart = (s: string): string => s.replace(/^[ \t]+/, "");

  const leadingIndentCols = (s: string, startCol = 0): number => {
    let col = startCol;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === " ") col += 1;
      else if (ch === "\t") col += 4 - (col % 4);
      else break;
    }
    return col - startCol;
  };

  /**
   * Expand leading `[ \t]+` containing tabs into equivalent spaces ONLY when the total physical
   * indent at `startCol` is `< 4` columns (CommonMark §2.2), so nested block markers like `> \t# x`
   * or `> \t\`\`\`` are recognized without turning indented code blocks (`>= 4` cols) into markers.
   */
  const expandLeadingIndentIfUnder4 = (s: string, startCol: number): string => {
    const m = /^[ \t]+/.exec(s);
    if (!m || !m[0].includes("\t")) return s;
    const cols = leadingIndentCols(m[0], startCol);
    if (cols >= 4) return s;
    return " ".repeat(cols) + s.slice(m[0].length);
  };

  const stripIndentCols = (s: string, cols: number, startCol = 0): string => {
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
  };

  const peelOneBlockquote = (
    s: string,
    startCol = 0,
  ): { matched: boolean; rest: string; nextCol: number } => {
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
  };

  /** Match `line` against an ordered stack of open `bq`/`list` containers, returning how many matched, remaining text, and physical column. */
  const matchStack = (
    line: string,
    stack: readonly MdContainer[],
  ): { matched: number; rest: string; col: number } => {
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
  };

  const closeFence = () => {
    fenceChar = "";
    fenceLen = 0;
    fenceContainers = [];
  };

  const closeHtml = () => {
    htmlEndRe = null;
    htmlEndsOnBlank = false;
    htmlIsCommentBlock = false;
    inRawHtmlComment = false;
    inRawHtmlTag = false;
    inRawHtmlTagQuote = null;
    htmlContainers = [];
  };
  /** Mask `<!-- ... -->` comments across lines inside CommonMark Type-6/7 raw HTML blocks while preserving quoted tag attributes (`<div title="<!-- sym -->">`). */
  const maskRawHtmlBlockLine = (lineText: string): string => {
    let out = "";
    let pos = 0;
    const len = lineText.length;
    while (pos < len) {
      if (inRawHtmlComment) {
        const closeIdx = lineText.indexOf("-->", pos);
        if (closeIdx === -1) {
          out += " ".repeat(len - pos);
          return out;
        }
        const end = closeIdx + 3;
        out += " ".repeat(end - pos);
        pos = end;
        inRawHtmlComment = false;
        continue;
      }
      if (inRawHtmlTag) {
        if (inRawHtmlTagQuote === null && lineText.startsWith("<!--", pos)) {
          // Malformed unclosed tag followed by an HTML comment (`<div <!-- sym -->`): end tag and mask comment.
          inRawHtmlTag = false;
          continue;
        }
        const ch = lineText[pos];
        if (inRawHtmlTagQuote !== null) {
          if (ch === inRawHtmlTagQuote) inRawHtmlTagQuote = null;
        } else if (ch === '"' || ch === "'") {
          inRawHtmlTagQuote = ch;
        } else if (ch === ">") {
          inRawHtmlTag = false;
        }
        out += ch;
        pos++;
        continue;
      }
      const ch = lineText[pos];
      if (ch === "<") {
        if (lineText.startsWith("<!--", pos)) {
          const closeIdx = lineText.indexOf("-->", pos + 4);
          if (closeIdx === -1) {
            out += " ".repeat(len - pos);
            inRawHtmlComment = true;
            return out;
          }
          const end = closeIdx + 3;
          out += " ".repeat(end - pos);
          pos = end;
          continue;
        }
        if (/^<[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/.test(lineText.slice(pos))) {
          inRawHtmlTag = true;
          out += ch;
          pos++;
          continue;
        }
      }
      out += ch;
      pos++;
    }
    return out;
  };

  /**
   * Consume leading CommonMark §4.7 link-reference definitions (`[label]: dest [title]`)
   * from a paragraph buffer before checking whether a Setext underline turns the remaining lines into a heading.
   */
  const stripLeadingLinkRefDefs = (
    pLines: readonly string[],
  ): { remaining: string[]; consumedLines: number } => {
    let idx = 0;
    const isValidDest = (tok: string): boolean => {
      if (tok.startsWith("<")) {
        if (tok.length < 2 || !tok.endsWith(">")) return false;
        for (let k = 1; k < tok.length - 1; k++) {
          const c = tok[k];
          if (c === "\\" && k + 1 < tok.length - 1) {
            k++;
            continue;
          }
          if (c === "<" || c === ">" || c === "\r" || c === "\n") return false;
        }
        return true;
      }
      if (tok.length === 0 || /[\x00-\x20\x7f]/.test(tok)) return false;
      let parens = 0;
      for (let k = 0; k < tok.length; k++) {
        const c = tok[k];
        if (c === "\\" && k + 1 < tok.length) {
          k++;
          continue;
        }
        if (c === "(") parens++;
        else if (c === ")") {
          parens--;
          if (parens < 0) return false;
        }
      }
      return parens === 0;
    };
    const consumeTitleFrom = (startText: string, startLineIdx: number): number | null => {
      const firstTrim = trimMdStart(startText);
      if (firstTrim.length === 0) return null;
      const open = firstTrim[0];
      const close = open === '"' ? '"' : open === "'" ? "'" : open === "(" ? ")" : "";
      if (!close) return null;
      let lineIdx = startLineIdx;
      let curText = firstTrim.slice(1);
      while (true) {
        for (let k = 0; k < curText.length; k++) {
          const ch = curText[k];
          if (ch === "\\" && k + 1 < curText.length) {
            k++;
            continue;
          }
          if (open === "(" && ch === "(") return null;
          if (ch === close) {
            // CommonMark §4.7: only trailing ASCII spaces/tabs are allowed after the closing title delimiter.
            return /^[ \t]*$/.test(curText.slice(k + 1)) ? lineIdx + 1 : null;
          }
        }
        lineIdx++;
        if (lineIdx >= pLines.length || isMdBlank(pLines[lineIdx])) return null;
        curText = pLines[lineIdx];
      }
    };

    while (idx < pLines.length) {
      const first = pLines[idx];
      // Match `[label]:` per CommonMark §4.7: line 0 of a paragraph already had <4 leading spaces,
      // while subsequent lines already buffered into the paragraph may have >=4 leading spaces.
      const openM = (idx === 0 ? /^ {0,3}\[([\s\S]*)$/ : /^[ \t]*\[([\s\S]*)$/).exec(first);
      if (!openM) break;
      let labelLineIdx = idx;
      let curText = openM[1];
      let labelChars = 0;
      let labelHasNonWs = false;
      let afterColon: string | null = null;
      let invalidLabel = false;
      while (true) {
        for (let k = 0; k < curText.length; k++) {
          const cp = curText.codePointAt(k) ?? 0;
          const ch = curText[k];
          if (ch === "\\" && k + 1 < curText.length) {
            labelHasNonWs = true;
            labelChars += 2;
            const escapedCp = curText.codePointAt(k + 1) ?? 0;
            k += escapedCp > 0xffff ? 2 : 1;
            continue;
          }
          if (ch === "[") {
            invalidLabel = true;
            break;
          }
          if (ch === "]") {
            if (curText[k + 1] === ":") {
              afterColon = curText.slice(k + 2);
            } else {
              invalidLabel = true;
            }
            break;
          }
          // CommonMark §2.2 / §4.7: a link label must contain at least one non-Unicode-whitespace character
          // (Unicode `Zs` category or `\t`, `\n`, `\f`, `\r`; notably U+FEFF is NOT CommonMark whitespace).
          if (!/^[\t\n\f\r\p{Zs}]$/u.test(ch)) labelHasNonWs = true;
          labelChars++;
          if (cp > 0xffff) k++;
        }
        if (invalidLabel || labelChars > 999 || afterColon !== null) break;
        labelLineIdx++;
        if (labelLineIdx >= pLines.length || isMdBlank(pLines[labelLineIdx])) {
          invalidLabel = true;
          break;
        }
        labelChars++; // newline
        curText = pLines[labelLineIdx];
      }
      if (invalidLabel || !labelHasNonWs || labelChars > 999 || afterColon === null) break;

      let rest = afterColon.replace(/^[ \t]+/, "");
      let destLineIdx = labelLineIdx;
      let nextIdx = labelLineIdx + 1;
      if (rest.length === 0) {
        if (nextIdx >= pLines.length) break;
        rest = trimMdStart(pLines[nextIdx]);
        destLineIdx = nextIdx;
        nextIdx++;
      }
      // Extract destination token (`<...>` scanning through first unescaped `>`, or non-space sequence).
      let dest = "";
      let afterDest = "";
      if (rest.startsWith("<")) {
        let closeGt = -1;
        for (let k = 1; k < rest.length; k++) {
          const c = rest[k];
          if (c === "\\" && k + 1 < rest.length) {
            k++;
            continue;
          }
          if (c === "<") break;
          if (c === ">") {
            closeGt = k;
            break;
          }
        }
        if (closeGt === -1) break;
        dest = rest.slice(0, closeGt + 1);
        afterDest = rest.slice(closeGt + 1);
      } else {
        const sp = rest.search(/[ \t]/);
        dest = sp === -1 ? rest : rest.slice(0, sp);
        afterDest = sp === -1 ? "" : rest.slice(sp);
      }
      if (!isValidDest(dest)) break;

      const afterTrim = trimMdSpaces(afterDest);
      if (afterTrim.length > 0) {
        // Same-line optional title (may span multiple lines) must be separated by whitespace.
        if (!/^[ \t]/.test(afterDest)) break;
        const afterTitleIdx = consumeTitleFrom(afterTrim, destLineIdx);
        if (afterTitleIdx === null) break;
        idx = afterTitleIdx;
        continue;
      }
      // Optional title starting on the immediately following line (may also span multiple lines).
      if (nextIdx < pLines.length) {
        const afterTitleIdx = consumeTitleFrom(pLines[nextIdx], nextIdx);
        if (afterTitleIdx !== null) {
          nextIdx = afterTitleIdx;
        }
      }
      idx = nextIdx;
    }
    return { remaining: pLines.slice(idx), consumedLines: idx };
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = i === 0 && rawLine.startsWith("\uFEFF") ? rawLine.slice(1) : rawLine;

    if (fenceLen > 0) {
      const m = matchStack(line, fenceContainers);
      if (m.matched < fenceContainers.length) {
        // An enclosing blockquote or list item exited -> close fence and reprocess line in its own context.
        closeFence();
        containers = containers.slice(0, m.matched);
        resetParagraph();
      } else {
        const closeRe = new RegExp(`^ {0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(expandLeadingIndentIfUnder4(m.rest, m.col))) {
          closeFence();
          resetParagraph();
        }
        continue;
      }
    }

    if (htmlEndRe !== null || htmlEndsOnBlank) {
      const m = matchStack(line, htmlContainers);
      if (m.matched < htmlContainers.length) {
        closeHtml();
        containers = containers.slice(0, m.matched);
        resetParagraph();
      } else if (htmlEndsOnBlank && isMdBlank(m.rest)) {
        closeHtml();
        resetParagraph();
        continue;
      } else {
        if (htmlEndRe !== null && htmlEndRe.test(m.rest)) {
          if (outLines && htmlIsCommentBlock) {
            const closeIdx = m.rest.indexOf("-->");
            const end = closeIdx + 3;
            outLines[i] = " ".repeat(end) + maskInlineMdHtmlComments(m.rest.slice(end));
          }
          closeHtml();
          resetParagraph();
        } else if (outLines && htmlIsCommentBlock) {
          outLines[i] = " ".repeat(m.rest.length);
        } else if (outLines && htmlEndsOnBlank) {
          outLines[i] = maskRawHtmlBlockLine(m.rest);
        }
        continue;
      }
    }

    const matched = matchStack(line, containers);
    const prevCount = containers.length;
    const unmatchedContainers = matched.matched < prevCount;
    const prevContainers = containers;
    containers = containers.slice(0, matched.matched);

    let cur = matched.rest;
    if (isMdBlank(cur)) {
      resetParagraph();
      continue;
    }

    // CommonMark §5.1/§5.2 lazy paragraph continuation: if an open paragraph is missing one or more
    // enclosing container markers (`>` or list indent) on this line, preserve the open paragraph and
    // its container stack UNLESS this line starts an interrupting block (blockquote, list item, fence,
    // HTML block 1–6, thematic break, or ATX heading). Note Setext underlines are never lazy continuations.
    let isLazyContinuation = false;
    if (unmatchedContainers) {
      if (inParagraph) {
        const startsBlockquote = peelOneBlockquote(cur).matched;
        const startsThematicBreak = THEMATIC_BREAK_RE.test(cur);
        const startsAtxHeading = /^ {0,3}#{1,6}(?:[ \t]|$)/.test(cur);
        const fenceOpen = /^ {0,3}(`{3,}|~{3,})/.exec(cur);
        const startsFence = Boolean(
          fenceOpen && !(fenceOpen[1][0] === "`" && cur.slice(fenceOpen[0].length).includes("`")),
        );
        const startsHtml1To6 =
          HTML_TYPE1_START_RE.test(cur) ||
          /^ {0,3}(?:<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/.test(cur) ||
          HTML_TYPE6_START_RE.test(cur);
        // At an outer container (missing enclosing blockquote/list marker), any list marker opens a new
        // outer list (including ordered lists starting at != 1 like `> First\n2. two`), terminating lazy continuation.
        const lmCheck = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)([\s\S]*)|$)/.exec(cur);
        const startsOuterList = Boolean(lmCheck);
        if (
          !startsBlockquote &&
          !startsThematicBreak &&
          !startsAtxHeading &&
          !startsFence &&
          !startsHtml1To6 &&
          !startsOuterList
        ) {
          containers = prevContainers;
          isLazyContinuation = true;
        } else {
          resetParagraph();
        }
      } else {
        resetParagraph();
      }
    }

    // Peel any newly opened blockquote or list-item containers on this line in exact nesting order,
    // preserving physical column position across nested markers so tab stops remain 4-column aligned.
    let colInScope = matched.col;
    while (!isLazyContinuation) {
      cur = expandLeadingIndentIfUnder4(cur, colInScope);
      const bq = peelOneBlockquote(cur, colInScope);
      if (bq.matched) {
        // Opening a child block inside an open list item makes the parent item non-empty (CommonMark §5.2).
        for (const c of containers) {
          if (c.kind === "list") c.emptySoFar = false;
        }
        containers.push({ kind: "bq" });
        cur = bq.rest;
        colInScope = bq.nextCol;
        resetParagraph();
        continue;
      }

      if (THEMATIC_BREAK_RE.test(cur)) {
        break;
      }

      const lm = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)([\s\S]*)|$)/.exec(cur);
      if (lm) {
        const leadSp = lm[1].length;
        const marker = lm[2];
        const ws = lm[3] ?? "";
        const rest = lm[4] ?? "";
        const isOrdered = /^\d+[.)]$/.test(marker);
        const startNum = isOrdered ? Number.parseInt(marker, 10) : 1;
        // CommonMark §5.2: an empty list item or an ordered list starting at != 1 cannot interrupt a paragraph.
        if (inParagraph && (rest.length === 0 || (isOrdered && startNum !== 1))) {
          break;
        }
        const wsCols = leadingIndentCols(ws, colInScope + leadSp + marker.length);
        // CommonMark §5.2: if >=5 spaces follow the list marker (or line is empty after marker),
        // only 1 space belongs to the list marker; the remaining >=4 spaces start indented code.
        const consumedAfter = rest.length === 0 || wsCols >= 5 ? 1 : wsCols;
        const itemIndent = leadSp + marker.length + consumedAfter;
        for (const c of containers) {
          if (c.kind === "list") c.emptySoFar = false;
        }
        containers.push({ kind: "list", contentIndent: itemIndent, emptySoFar: rest.length === 0 });
        colInScope += itemIndent;
        cur = rest.length === 0 ? "" : " ".repeat(wsCols - consumedAfter) + rest;
        resetParagraph();
        continue;
      }
      break;
    }
    cur = expandLeadingIndentIfUnder4(cur, colInScope);

    if (isMdBlank(cur)) {
      resetParagraph();
      continue;
    }
    // Non-blank content inside open list items marks them non-empty so subsequent blank lines do not close them.
    for (const c of containers) {
      if (c.kind === "list") c.emptySoFar = false;
    }

    // CommonMark §4.3 Setext heading underline (must be checked BEFORE thematic breaks because `---` after a paragraph is H2).
    // Strip leading CommonMark §4.7 link-reference definitions first; if nothing remains, `---` falls through as a thematic break.
    if (inParagraph && !isLazyContinuation && sameContainers(containers, paraContainers)) {
      const setext = /^ {0,3}(=+|-+)[ \t]*$/.exec(cur);
      if (setext) {
        const { remaining, consumedLines } = stripLeadingLinkRefDefs(paraLines);
        const startLine = paraStartLine + consumedLines;
        resetParagraph();
        if (remaining.length > 0) {
          const level = setext[1][0] === "=" ? 1 : 2;
          const rawTitle = trimMdSpaces(remaining.map((l) => trimMdSpaces(l)).join(" "));
          if (level <= maxDepth + 2) {
            rawHeadings.push({ level, text: rawTitle, startLine, empty: rawTitle.length === 0 });
          }
          continue;
        }
        // All preceding paragraph lines were link-reference definitions; fall through so `---` is treated as a thematic break.
      }
    }

    // Fenced code block start
    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(cur);
    if (openMatch) {
      const marker = openMatch[1];
      const rest = cur.slice(openMatch[0].length);
      if (!(marker[0] === "`" && rest.includes("`"))) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceContainers = [...containers];
        resetParagraph();
        continue;
      }
    }

    // CommonMark HTML block start (types 1–7)
    let matchedHtml = false;
    let startEndRe: RegExp | null = null;
    let startEndsOnBlank = false;
    let startIsComment = false;
    if (HTML_TYPE1_START_RE.test(cur)) {
      matchedHtml = true;
      startEndRe = HTML_TYPE1_END_RE;
    } else if (/^ {0,3}<!--/.test(cur)) {
      matchedHtml = true;
      startEndRe = /-->/;
      startIsComment = true;
    } else if (/^ {0,3}<\?/.test(cur)) {
      matchedHtml = true;
      startEndRe = /\?>/;
    } else if (/^ {0,3}<![A-Za-z]/.test(cur)) {
      matchedHtml = true;
      startEndRe = />/;
    } else if (/^ {0,3}<!\[CDATA\[/.test(cur)) {
      matchedHtml = true;
      startEndRe = /\]\]>/;
    } else if (HTML_TYPE6_START_RE.test(cur)) {
      matchedHtml = true;
      startEndsOnBlank = true;
    } else if (!inParagraph && HTML_TYPE7_START_RE.test(cur)) {
      matchedHtml = true;
      startEndsOnBlank = true;
    }
    if (matchedHtml) {
      resetParagraph();
      if (outLines && startIsComment) {
        const openIdx = cur.indexOf("<!--");
        const closeIdx = cur.indexOf("-->", openIdx + 4);
        if (closeIdx !== -1) {
          const end = closeIdx + 3;
          outLines[i] =
            cur.slice(0, openIdx) +
            " ".repeat(end - openIdx) +
            maskInlineMdHtmlComments(cur.slice(end));
        } else {
          outLines[i] = cur.slice(0, openIdx) + " ".repeat(cur.length - openIdx);
        }
      } else if (outLines && startEndsOnBlank) {
        inRawHtmlComment = false;
        inRawHtmlTag = false;
        inRawHtmlTagQuote = null;
        outLines[i] = maskRawHtmlBlockLine(cur);
      }
      if (startEndRe !== null && startEndRe.test(cur)) {
        // Single-line HTML block opens and closes on the same line.
        continue;
      }
      htmlEndRe = startEndRe;
      htmlEndsOnBlank = startEndsOnBlank;
      htmlIsCommentBlock = startIsComment;
      htmlContainers = [...containers];
      continue;
    }

    if (THEMATIC_BREAK_RE.test(cur)) {
      resetParagraph();
      continue;
    }

    // ATX heading (0–3 leading spaces; >=4 leading spaces is indented code, not a heading).
    // Use `[\s\S]*` so Unicode line separators (U+2028/U+2029) stay part of the single split line,
    // and restrict syntactic trimming to ASCII space/tab (never stripping U+00A0 NBSP).
    const h = /^ {0,3}(#{1,6})(?:[ \t]+([\s\S]*))?$/.exec(cur);
    if (h) {
      resetParagraph();
      if (outLines) {
        outLines[i] = maskInlineMdHtmlComments(cur);
      }
      const level = h[1].length;
      if (level > maxDepth + 2) continue;

      const rawRest = trimMdSpaces(h[2] ?? "");
      const rawTitle = /^#+[ \t]*$/.test(rawRest)
        ? ""
        : trimMdSpaces(rawRest.replace(/[ \t]+#+[ \t]*$/, ""));
      rawHeadings.push({ level, text: rawTitle, startLine: i + 1, empty: rawTitle.length === 0 });
      continue;
    }

    // Indented code block (>=4 spaces) does not start a paragraph; ordinary text starts/continues one.
    if (inParagraph) {
      paraLines.push(cur);
      paraLineIndices.push(i);
    } else if (leadingIndentCols(cur, colInScope) < 4) {
      inParagraph = true;
      paraStartLine = i + 1;
      paraLines = [cur];
      paraLineIndices = [i];
      paraContainers = [...containers];
    }
  }
  resetParagraph();

  const entries: OutlineEntry[] = [];
  for (let idx = 0; idx < rawHeadings.length; idx++) {
    const cur = rawHeadings[idx];
    if (cur.empty) continue;
    let endLine = lines.length;
    for (let j = idx + 1; j < rawHeadings.length; j++) {
      if (rawHeadings[j].level <= cur.level) {
        endLine = rawHeadings[j].startLine - 1;
        break;
      }
    }
    const displayTitle = clampChars(cur.text, MAX_SIGNATURE_CHARS);
    entries.push({
      kind: `h${cur.level}`,
      name: cur.text,
      qualifiedName: cur.text,
      signature: `${"#".repeat(cur.level)} ${displayTitle}`,
      startLine: cur.startLine,
      endLine,
      nameLine: cur.startLine,
      depth: cur.level - 1,
    });
  }

  return {
    outline: {
      path,
      language: "markdown",
      totalLines: lines.length,
      totalSymbols: entries.length,
      entries,
    },
    ...(outLines ? { maskedLines: outLines } : {}),
  };
}

export function outlineMarkdown(path: string, source: string, maxDepth: number): FileOutline {
  return parseMarkdownDocument(path, source, maxDepth, false).outline;
}

/**
 * Mask HTML comments (`<!-- ... -->`) in Markdown using the CommonMark block parser so fenced
 * code blocks (including blockquoted/list-nested fences), indented code blocks (including tab-stop
 * indentation and blocks after headings), Type-2 HTML comment blocks interrupting paragraphs, and
 * paragraph-bounded inline spans are all handled accurately.
 */
export function maskMarkdownHtmlComments(source: string): string {
  // biome-ignore lint/style/noNonNullAssertion: parseMarkdownDocument fills maskedLines when its masking argument is true.
  return parseMarkdownDocument("", source, 0, true).maskedLines!.join("\n");
}
