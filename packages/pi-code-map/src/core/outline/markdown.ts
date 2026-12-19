import { splitLines } from "../lines.ts";
import { clampChars } from "../text.ts";
import { createRawHtmlMasker, maskInlineMdHtmlComments } from "./markdown/comments.ts";
import {
  expandLeadingIndentIfUnder4,
  isMdBlank,
  leadingIndentCols,
  markNonEmpty,
  matchStack,
  type MdContainer,
  peelOneBlockquote,
  sameContainers,
} from "./markdown/containers.ts";
import { countLinkRefLines } from "./markdown/link-refs.ts";
import { MAX_SIGNATURE_CHARS } from "./signature.ts";
import type { FileOutline, OutlineEntry } from "./types.ts";

const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_MARKER_RE = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)([\s\S]*)|$)/;
/** `[\s\S]*` keeps Unicode line separators (U+2028/U+2029) inside the heading's line. */
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+([\s\S]*))?$/;

const HTML_COMMENT_END_RE = /-->/;
/** Starts of CommonMark HTML blocks of types 1 to 5, with the text that ends each. */
const HTML_BLOCKS_WITH_END: readonly (readonly [start: RegExp, end: RegExp])[] = [
  [/^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^ {0,3}<!--/, HTML_COMMENT_END_RE],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
];
// CommonMark §4.6 type 6: block tag name must be followed by ASCII space/tab, `>`, `/>`, or end-of-line (never `<div/foo` or `<div\u00a0x`).
const HTML_TYPE6_START_RE =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/?>|$)/i;
const HTML_TYPE7_START_RE =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;

const trimMdSpaces = (s: string): string => s.replace(/^[ \t]+|[ \t]+$/g, "");

interface Heading {
  readonly level: number;
  /** Empty for `#` alone, which ends a section without being listed. */
  readonly text: string;
  readonly startLine: number;
}

interface Fence {
  readonly closeRe: RegExp;
  readonly containers: readonly MdContainer[];
}

interface HtmlBlock {
  /** Null when a blank line ends the block (types 6 and 7). */
  readonly endRe: RegExp | null;
  /** Null for blocks whose text is not searched for comments (types 1 and 3 to 5). */
  readonly maskLine: ((line: string) => string) | null;
  readonly containers: readonly MdContainer[];
}

interface Paragraph {
  /** Zero-based index of its first line. Its lines are consecutive. */
  readonly start: number;
  readonly lines: string[];
  readonly containers: readonly MdContainer[];
}

/** The marker of an opening code fence. A backtick fence cannot have backticks after its marker. */
function openingFence(text: string): string | null {
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(text);
  if (!m || (m[1][0] === "`" && text.slice(m[0].length).includes("`"))) return null;
  return m[1];
}

/** The kind of HTML block a line starts. Type 7 cannot interrupt a paragraph. */
function openingHtmlBlock(text: string, inParagraph: boolean): Pick<HtmlBlock, "endRe"> | null {
  const withEnd = HTML_BLOCKS_WITH_END.find(([start]) => start.test(text));
  if (withEnd) return { endRe: withEnd[1] };
  return HTML_TYPE6_START_RE.test(text) || (!inParagraph && HTML_TYPE7_START_RE.test(text))
    ? { endRe: null }
    : null;
}

/** Whether a line outside some containers of the open paragraph starts a block instead of continuing it lazily. */
function interruptsLazyParagraph(text: string): boolean {
  return (
    peelOneBlockquote(text).matched ||
    THEMATIC_BREAK_RE.test(text) ||
    ATX_HEADING_RE.test(text) ||
    openingFence(text) !== null ||
    openingHtmlBlock(text, true) !== null ||
    // Out here any list marker opens a new list, even one that does not start at 1 (`> First\n2. two`).
    LIST_MARKER_RE.test(text)
  );
}

/** Blank out an HTML comment block's text from `start` through its `-->`, and inline comments after that. */
function maskCommentBlockLine(text: string, start: number, searchFrom: number): string {
  const close = text.indexOf("-->", searchFrom);
  const end = close === -1 ? text.length : close + 3;
  return text.slice(0, start) + " ".repeat(end - start) + maskInlineMdHtmlComments(text.slice(end));
}

/**
 * Find the ATX and Setext headings of a CommonMark document, tracking nested blockquotes and list items, code fences
 * and HTML blocks so that their content is never taken for a heading. With `masked`, a copy of `lines`, also replace
 * the lines that can hold HTML comments by their text with those comments blanked out.
 */
function parseHeadings(lines: readonly string[], masked: string[] | null): Heading[] {
  const headings: Heading[] = [];
  let containers: MdContainer[] = [];
  let fence: Fence | null = null;
  let html: HtmlBlock | null = null;
  let paragraph: Paragraph | null = null;

  const closeParagraph = () => {
    if (masked && paragraph) {
      const { start } = paragraph;
      const text = maskInlineMdHtmlComments(paragraph.lines.join("\n")).split("\n");
      for (const [k, line] of text.entries()) masked[start + k] = line;
    }
    paragraph = null;
  };

  for (const [i, rawLine] of lines.entries()) {
    const line = i === 0 && rawLine.startsWith("\uFEFF") ? rawLine.slice(1) : rawLine;

    // Leaving a container of an open fence or HTML block closes it, and the line is then read in its own context.
    if (fence) {
      const { matched, rest, col } = matchStack(line, fence.containers);
      if (matched === fence.containers.length) {
        if (fence.closeRe.test(expandLeadingIndentIfUnder4(rest, col))) fence = null;
        continue;
      }
      fence = null;
      containers = containers.slice(0, matched);
    }
    if (html) {
      const { matched, rest } = matchStack(line, html.containers);
      if (matched === html.containers.length) {
        if (html.endRe === null && isMdBlank(rest)) {
          html = null;
          continue;
        }
        if (masked && html.maskLine) masked[i] = html.maskLine(rest);
        if (html.endRe?.test(rest)) html = null;
        continue;
      }
      html = null;
      containers = containers.slice(0, matched);
    }

    const outer = matchStack(line, containers);
    const previous = containers;
    containers = containers.slice(0, outer.matched);
    let cur = outer.rest;
    if (isMdBlank(cur)) {
      closeParagraph();
      continue;
    }

    // CommonMark §5.1/§5.2 lazy continuation: text may continue a paragraph without its container markers.
    let isLazy = false;
    if (containers.length < previous.length) {
      isLazy = paragraph !== null && !interruptsLazyParagraph(cur);
      if (isLazy) containers = previous;
      else closeParagraph();
    }

    // Peel the containers opened on this line in nesting order, keeping the physical column so that tab stops align.
    let col = outer.col;
    while (!isLazy) {
      cur = expandLeadingIndentIfUnder4(cur, col);
      const quote = peelOneBlockquote(cur, col);
      if (quote.matched) {
        markNonEmpty(containers);
        containers.push({ kind: "bq" });
        cur = quote.rest;
        col = quote.nextCol;
        closeParagraph();
        continue;
      }
      const item = THEMATIC_BREAK_RE.test(cur) ? null : LIST_MARKER_RE.exec(cur);
      if (!item) break;
      const [, lead, marker, space = "", rest = ""] = item;
      // CommonMark §5.2: an empty item or an ordered list that does not start at 1 cannot interrupt a paragraph.
      const isFirst = !/^\d/.test(marker) || Number.parseInt(marker, 10) === 1;
      if (paragraph && (rest.length === 0 || !isFirst)) break;
      const markerEnd = lead.length + marker.length;
      const spaceCols = leadingIndentCols(space, col + markerEnd);
      // With 5 or more spaces after the marker only one belongs to it, and the others start indented code.
      const ownSpace = rest.length === 0 || spaceCols >= 5 ? 1 : spaceCols;
      const contentIndent = markerEnd + ownSpace;
      markNonEmpty(containers);
      containers.push({ kind: "list", contentIndent, emptySoFar: rest.length === 0 });
      col += contentIndent;
      cur = rest.length === 0 ? "" : " ".repeat(spaceCols - ownSpace) + rest;
      closeParagraph();
    }
    cur = expandLeadingIndentIfUnder4(cur, col);
    if (isMdBlank(cur)) {
      closeParagraph();
      continue;
    }
    markNonEmpty(containers);

    // A Setext underline comes before thematic breaks, because `---` after a paragraph is an h2. After nothing but
    // link reference definitions it is a thematic break.
    const open: Paragraph | null = paragraph;
    if (open && !isLazy && sameContainers(containers, open.containers)) {
      const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(cur);
      if (underline) {
        const definitionLines = countLinkRefLines(open.lines);
        closeParagraph();
        if (definitionLines < open.lines.length) {
          headings.push({
            level: underline[1][0] === "=" ? 1 : 2,
            text: trimMdSpaces(open.lines.slice(definitionLines).map(trimMdSpaces).join(" ")),
            startLine: open.start + definitionLines + 1,
          });
          continue;
        }
      }
    }

    const marker = openingFence(cur);
    if (marker) {
      closeParagraph();
      fence = {
        closeRe: new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`),
        containers: [...containers],
      };
      continue;
    }

    const block = openingHtmlBlock(cur, paragraph !== null);
    if (block) {
      closeParagraph();
      const { endRe } = block;
      const isComment = endRe === HTML_COMMENT_END_RE;
      const maskLine = isComment
        ? (text: string) => maskCommentBlockLine(text, 0, 0)
        : endRe === null
          ? createRawHtmlMasker()
          : null;
      if (masked && isComment) {
        const start = cur.indexOf("<!--");
        masked[i] = maskCommentBlockLine(cur, start, start + 4);
      } else if (masked && maskLine) {
        masked[i] = maskLine(cur);
      }
      if (!endRe?.test(cur)) html = { endRe, maskLine, containers: [...containers] };
      continue;
    }

    if (THEMATIC_BREAK_RE.test(cur)) {
      closeParagraph();
      continue;
    }

    const atx = ATX_HEADING_RE.exec(cur);
    if (atx) {
      closeParagraph();
      if (masked) masked[i] = maskInlineMdHtmlComments(cur);
      const [, marks, rest = ""] = atx;
      // A closing `#` run counts only after whitespace, so `## C#` keeps its name.
      const text = trimMdSpaces(` ${trimMdSpaces(rest)}`.replace(/[ \t]+#+$/, ""));
      headings.push({ level: marks.length, text, startLine: i + 1 });
      continue;
    }

    if (paragraph) (paragraph as Paragraph).lines.push(cur);
    // Text indented by 4 or more columns is code.
    else if (leadingIndentCols(cur, col) < 4) {
      paragraph = { start: i, lines: [cur], containers: [...containers] };
    }
  }
  closeParagraph();
  return headings;
}

/** The headings of a Markdown file as symbols, each reaching to the next heading of its level or above. */
export function outlineMarkdown(path: string, source: string, maxDepth: number): FileOutline {
  const lines = splitLines(source);
  const headings = parseHeadings(lines, null);
  const entries: OutlineEntry[] = [];
  for (const [i, { level, text, startLine }] of headings.entries()) {
    if (text === "" || level > maxDepth + 2) continue;
    let end = i + 1;
    while (end < headings.length && headings[end].level > level) end++;
    entries.push({
      kind: `h${level}`,
      name: text,
      qualifiedName: text,
      signature: `${"#".repeat(level)} ${clampChars(text, MAX_SIGNATURE_CHARS)}`,
      startLine,
      endLine: headings[end] ? headings[end].startLine - 1 : lines.length,
      nameLine: startLine,
      depth: level - 1,
    });
  }
  return {
    path,
    language: "markdown",
    totalLines: lines.length,
    totalSymbols: entries.length,
    entries,
  };
}

/** Blank out the HTML comments of a Markdown file outside code blocks and code spans. */
export function maskMarkdownHtmlComments(source: string): string {
  const masked = splitLines(source);
  parseHeadings([...masked], masked);
  return masked.join("\n");
}
