import { statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Token, Tokens } from "@earendil-works/pi-tui";
import { createPiParser } from "./pi-parser.ts";
import { type WslPaths, wslFileTarget } from "./wsl.ts";

export interface FileContext {
  readonly cwd: string;
  readonly home: string;
  readonly wsl?: WslPaths;
}

interface FileTarget {
  readonly localPath: string | undefined;
  readonly href: string;
}

const parser = createPiParser();
const inlineRules = parser.Lexer.rules.inline.gfm;

const SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const DRIVE = /^[a-zA-Z]:[\\/](?![\\/])/;
// `localhost:5173`, `127.0.0.1:8080/x`, `[::1]:3000`: dev servers, not `file:line` references.
const HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-fA-F:]+\])(?::\d+)?(?:[/?#]|$)/i;
const WEB = /^www\./i;
const EMAIL = /^[^\s/@]+@[^\s/@]+\.[a-zA-Z]{2,}$/;
// `README.md#install`, `page.html?x=1`, `README.md:42#intro`. Only after a file extension and optional line
// suffix, so `C#/notes.md` and `issue#12.md` stay whole.
const FRAGMENT = /(\.[a-zA-Z\d]+(?::\d+(?:[-:]\d+)?)?)[?#].*$/;
// `src/app.ts:42`, `src/app.ts:42:7`, `src/app.ts:42-60`
const LINE_SUFFIX = /:\d+(?:[-:]\d+)?$/;
const PERCENT_ESCAPE = /%[0-9a-fA-F]{2}/;

/**
 * Map a Markdown link destination to an absolute `file://` URL, or return undefined to leave it alone.
 *
 * Converted: relative paths, absolute paths (including Windows drive letters), and home paths.
 * Left alone: URI schemes (except local Linux file URLs in WSL), anchors, queries, network references,
 * `localhost` and IP addresses, `www.` hosts, and email addresses.
 * A trailing `:line`, `:line:col`, or `:start-end` is dropped because file URLs have no line syntax.
 * A `#fragment` or `?query` after a file extension is dropped for the same reason.
 */
export function toFileUrl(href: string, context: FileContext): string | undefined {
  if (!href || href.startsWith("#") || href.startsWith("?")) return undefined;
  if (HOST.test(href) || WEB.test(href) || EMAIL.test(href)) return undefined;

  // Existing Windows file URLs and non-local authorities already have their own destination.
  if (context.wsl && /^file:\/\/(?:localhost)?\/(?![a-z]:\/|\/)/i.test(href)) {
    try {
      const path = fileURLToPath(href, { windows: false });
      return resolveFile(path, context)?.href;
    } catch {
      // Invalid percent escapes and encoded separators aren't usable local file URLs.
      return undefined;
    }
  }

  let target = href.replace(FRAGMENT, "$1").replace(LINE_SUFFIX, "");

  if (PERCENT_ESCAPE.test(target)) {
    try {
      target = decodeURIComponent(target);
    } catch {
      return undefined;
    }
  }
  return resolveFile(target, context)?.href;
}

/** Code spans contain literal paths, so percent signs and fragments belong to the filename. */
export function codeFileTarget(text: string, context: FileContext): FileTarget | undefined {
  if (!/[.\\/]/.test(text) || text.trim() !== text) return undefined;
  return resolveFile(text.replace(LINE_SUFFIX, ""), context);
}

/** The URL of the file a code span names, or undefined when there is none. */
export function existingFileUrl(text: string, context: FileContext): string | undefined {
  const target = codeFileTarget(text, context);
  if (!target?.localPath) return undefined;
  try {
    return statSync(target.localPath, { throwIfNoEntry: false })?.isFile()
      ? target.href
      : undefined;
  } catch {
    // An inaccessible or invalid path should leave the code span and other links usable.
    return undefined;
  }
}

function resolveFile(target: string, { cwd, home, wsl }: FileContext): FileTarget | undefined {
  // Markdown can collapse the leading double backslash of a UNC path into one.
  if (!target || target.includes("\0") || /^(?:\\|\/[\\/])/.test(target)) return undefined;
  if (/^[\\/]{2}/.test(cwd)) return undefined;
  // Windows Terminal treats backslashes as separators. Resolve them before testing the Linux file too.
  if (wsl) target = target.replaceAll("\\", "/");
  if (target.startsWith("/") && DRIVE.test(target.slice(1))) target = target.slice(1);
  if (SCHEME.test(target) && !DRIVE.test(target)) return undefined;

  const windows = DRIVE.test(cwd) || DRIVE.test(target);
  if (target === "~" || target.startsWith("~/") || (windows && target.startsWith("~\\"))) {
    target = home + target.slice(1);
  }
  const absolute = (windows ? win32 : posix).resolve(cwd, target);
  if (wsl) return wslFileTarget(absolute, wsl);
  return { localPath: absolute, href: pathToFileURL(absolute, { windows }).href };
}

type ResolveLink = (href: string) => string | undefined;

/**
 * Rewrite local-file link destinations in Markdown to absolute `file://` URLs.
 *
 * Pi's lexer separates explicit links and optional file code spans from code blocks, math and
 * escaped brackets. Each link is rewritten in place as an inline link; its label and
 * title keep their original source text. If a token can't be placed in the source, the rest of that
 * block is left alone rather than risk editing the wrong span.
 */
export function rewriteFileLinks(
  markdown: string,
  toUrl: ResolveLink,
  codeUrl?: ResolveLink,
): string {
  // Lex what Pi lexes: Pi swaps tabs for three spaces before parsing, and marked folds CRLF into LF.
  const source = markdown.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let blockEnd = 0;

  for (const block of parser.lexer(source)) {
    // Blocks are searched for rather than summed: marked drops some source, such as duplicate link definitions.
    const blockStart = source.indexOf(block.raw, blockEnd);
    if (blockStart < 0) break;
    blockEnd = blockStart + block.raw.length;
    let cursor = blockStart;

    for (const token of leafTokens(block)) {
      const span = locate(source, token.raw, cursor, blockEnd);
      if (!span) break;
      cursor = span.end;
      if (codeUrl && token.type === "codespan" && typeof token.text === "string") {
        // A leading bang would turn the generated link into an image.
        if (source[span.start - 1] === "!" || token.raw.includes("\n")) continue;
        const url = codeUrl(token.text);
        if (url) edits.push({ ...span, text: `[${source.slice(span.start, span.end)}](<${url}>)` });
        continue;
      }
      if (token.type !== "link" || !("href" in token) || typeof token.href !== "string") continue;
      const text = rebuildLink(token.href, token.title, source.slice(span.start, span.end), toUrl);
      if (text !== undefined) edits.push({ ...span, text });
    }
  }

  if (edits.length === 0) return markdown;
  const parts: string[] = [];
  let position = 0;
  for (const edit of edits) {
    parts.push(source.slice(position, edit.start), edit.text);
    position = edit.end;
  }
  parts.push(source.slice(position));
  return parts.join("");
}

/**
 * Find a token's source span at or after `from`. Inside lists and blockquotes, marked strips each line's
 * indent and `>` marker from nested tokens, so a multi-line raw may have extra prefix at each line start.
 * Inside tables, marked unescapes `\|` in cell tokens.
 */
function locate(
  source: string,
  raw: string,
  from: number,
  limit: number,
): { start: number; end: number } | undefined {
  if (!raw) return { start: from, end: from };
  let start: number;
  let end: number;
  if (raw.includes("\n") || raw.includes("|")) {
    const lines = raw.split("\n").map((line) => escapeRegExp(line).replaceAll("\\|", "\\\\?\\|"));
    const pattern = new RegExp(lines.join("\\n[ >]*"), "g");
    pattern.lastIndex = from;
    const match = pattern.exec(source);
    if (!match) return undefined;
    start = match.index;
    end = start + match[0].length;
  } else {
    start = source.indexOf(raw, from);
    end = start + raw.length;
  }
  return start < 0 || end > limit ? undefined : { start, end };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Leave link labels and image descriptions intact, even when they contain code spans.
 * marked's Token union includes Tokens.Generic, whose `type` is any string, so checking `type`
 * cannot narrow it; the casts below follow those checks.
 */
function* leafTokens(token: Token): Generator<Token> {
  if (token.type === "link" || token.type === "image") {
    yield token;
    return;
  }
  if (token.type === "list") {
    for (const item of (token as Tokens.List).items) yield* leafTokens(item);
    return;
  }
  if (token.type === "table") {
    const table = token as Tokens.Table;
    for (const cell of table.header) yield* children(cell.tokens);
    for (const row of table.rows) for (const cell of row) yield* children(cell.tokens);
    return;
  }
  if ("tokens" in token && Array.isArray(token.tokens) && token.tokens.length > 0) {
    yield* children(token.tokens);
    return;
  }
  yield token;
}

function* children(tokens: Token[]): Generator<Token> {
  for (const token of tokens) yield* leafTokens(token);
}

function rebuildLink(
  href: string,
  title: string | null | undefined,
  raw: string,
  toUrl: ResolveLink,
): string | undefined {
  const inline = inlineRules.link.exec(raw);
  if (inline && inline[0] === raw) {
    // Marked unescapes \. and \_ even when they separate Windows path components.
    const destination = inline[2].startsWith("<") ? inline[2].slice(1, -1) : inline[2];
    const backslashPath = /^(?:[a-z]:|[^:/\\]+)\\(?![()])/i.test(destination);
    const url = toUrl(backslashPath ? destination : href);
    if (!url) return undefined;
    const suffix = inline[3] ? ` ${inline[3]}` : "";
    return `[${inline[1]}](<${url}>${suffix})`;
  }
  // Reference links (`[label][ref]`, `[label][]`, `[label]`) take their destination from a definition elsewhere.
  const reference = inlineRules.reflink.exec(raw) ?? inlineRules.nolink.exec(raw);
  if (reference && reference[0] === raw) {
    const url = toUrl(href);
    if (!url) return undefined;
    const suffix = title ? ` "${title.replace(/["\\]/g, "\\$&")}"` : "";
    return `[${reference[1]}](<${url}>${suffix})`;
  }
  return undefined;
}
