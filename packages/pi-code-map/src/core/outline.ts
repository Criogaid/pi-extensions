import { readUtf8TextFile, splitLines } from "./lines.ts";
import {
  type FileFingerprint,
  getCachedOutline,
  setCachedOutline,
  statFingerprint,
} from "./outline/cache.ts";
import { EXT_TO_KEY, LANG_SPECS, normalizeOutlineExt } from "./outline/languages.ts";
import { outlineMarkdown } from "./outline/markdown.ts";
import { parseEntries } from "./outline/parse.ts";
import type { FileOutline, OutlineEntry } from "./outline/types.ts";
import { clampText, utf8Bytes } from "./text.ts";

export const MAX_OUTLINE_DEPTH = 64;

/** Keep BigInt disk fingerprints off the enumerable FileOutline object so `JSON.stringify(outline)` never throws. */
const outlineFingerprints = new WeakMap<FileOutline, FileFingerprint>();

export function getOutlineFingerprint(outline: FileOutline | undefined): FileFingerprint | null {
  return outline ? (outlineFingerprints.get(outline) ?? null) : null;
}

function applySymbolFilter(
  entries: readonly OutlineEntry[],
  filter?: string,
): readonly OutlineEntry[] {
  const needle = filter?.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!needle) return entries;
  const lower = needle.toLowerCase();
  return entries.filter(
    (e) =>
      e.name.toLowerCase().includes(lower) ||
      e.qualifiedName.toLowerCase().includes(lower) ||
      e.signature.toLowerCase().includes(lower),
  );
}

type ParsedOutline = Pick<FileOutline, "language" | "totalLines" | "entries">;

async function parseOutline(
  filePath: string,
  displayPath: string,
  source: string,
  maxDepth: number,
): Promise<ParsedOutline> {
  const ext = normalizeOutlineExt(filePath);
  if (ext === ".md" || ext === ".mdx") return outlineMarkdown(displayPath, source, maxDepth);
  const totalLines = splitLines(source).length;
  const key = EXT_TO_KEY[ext];
  if (!key) return { language: "unsupported", totalLines, entries: [] };
  const spec = LANG_SPECS[key];
  return { language: spec.id, totalLines, entries: await parseEntries(spec, source, maxDepth) };
}

/**
 * Parse a source or Markdown file and return its compact symbol/heading outline with exact line spans.
 */
export async function outlineFile(
  filePath: string,
  options: {
    readonly source?: string;
    /** Pre/post-verified disk fingerprint paired with `source` so callers like `planSlices` can safely reuse/populate the AST cache. */
    readonly fingerprint?: FileFingerprint | null;
    /** When true and `outlineFile` reads disk on a cache miss, attach the read `source` to the result (never stored in the cache). */
    readonly includeSource?: boolean;
    readonly displayPath?: string;
    readonly maxDepth?: number;
    readonly filter?: string;
  } = {},
): Promise<FileOutline> {
  const displayPath = options.displayPath ?? filePath;
  const maxDepth = options.maxDepth ?? 2;

  // Capture file identity BEFORE reading (or reuse caller's verified pre/post fingerprint for disk-read source).
  const preStat =
    options.source === undefined ? statFingerprint(filePath) : (options.fingerprint ?? null);
  const canUseCache = options.source === undefined || preStat !== null;

  const present = (
    parsed: ParsedOutline,
    fingerprint: FileFingerprint | null,
    readSource?: string,
  ): FileOutline => {
    const depthLimit = parsed.language === "markdown" ? maxDepth + 1 : maxDepth;
    const depthAllowed = parsed.entries.filter((e) => e.depth <= depthLimit);
    const outline: FileOutline = {
      path: displayPath,
      language: parsed.language,
      totalLines: parsed.totalLines,
      totalSymbols: depthAllowed.length,
      entries: applySymbolFilter(depthAllowed, options.filter),
      ...(readSource !== undefined ? { source: readSource } : {}),
      ...(options.filter ? { filter: options.filter } : {}),
    };
    if (fingerprint) outlineFingerprints.set(outline, fingerprint);
    return outline;
  };

  const cached = canUseCache ? getCachedOutline(filePath, preStat) : undefined;
  if (cached) return present(cached, preStat);

  const source = options.source ?? readUtf8TextFile(filePath, displayPath);
  // The cache holds full-depth outlines so that a later call may ask for any depth.
  const parsed = await parseOutline(
    filePath,
    displayPath,
    source,
    canUseCache ? MAX_OUTLINE_DEPTH : maxDepth,
  );
  const verified =
    canUseCache &&
    setCachedOutline(filePath, preStat, {
      language: parsed.language,
      totalLines: parsed.totalLines,
      entries: parsed.entries,
    });
  return present(
    parsed,
    verified ? preStat : null,
    options.source === undefined && options.includeSource ? source : undefined,
  );
}

export function formatOutline(
  outline: FileOutline,
  options: { readonly maxBytes?: number } = {},
): string {
  const symNote = outline.filter
    ? `${outline.entries.length}/${outline.totalSymbols} symbols matching "${outline.filter}"`
    : `${outline.entries.length} symbols`;
  const header = `${outline.path} · ${outline.totalLines} lines (${outline.language}, ${symNote})`;
  const maxBytes = options.maxBytes;
  if (outline.entries.length === 0) {
    return maxBytes !== undefined ? clampText(header, maxBytes) : header;
  }
  const outRows: string[] = [header];
  let used = utf8Bytes(header);
  let omitted = 0;

  // Detect duplicate short names so disambiguating qualified names are visible when needed.
  const nameCounts = new Map<string, number>();
  for (const e of outline.entries) {
    nameCounts.set(e.name, (nameCounts.get(e.name) ?? 0) + 1);
  }

  for (let i = 0; i < outline.entries.length; i++) {
    const e = outline.entries[i];
    const indent = "  ".repeat(Math.min(e.depth, 3));
    const span = e.startLine === e.endLine ? `L${e.startLine}` : `L${e.startLine}-${e.endLine}`;
    const qNote =
      (nameCounts.get(e.name) ?? 0) > 1 && e.qualifiedName !== e.name
        ? `  // ${e.qualifiedName}`
        : "";
    let row = `${indent}[${span}] ${e.signature}${qNote}`;

    if (maxBytes !== undefined && used + utf8Bytes(row) + 1 > maxBytes) {
      if (i === 0) {
        // Bound even the first row strictly within maxBytes while preserving the span locator.
        const avail = Math.max(24, maxBytes - used - 2);
        row = clampText(row, avail);
        outRows.push(row);
        used += utf8Bytes(row) + 1;
        omitted = outline.entries.length - 1;
        break;
      }
      omitted = outline.entries.length - i;
      break;
    }
    outRows.push(row);
    used += utf8Bytes(row) + 1;
  }

  if (maxBytes !== undefined && omitted > 0) {
    const note = `[... ${omitted} symbols omitted by ${maxBytes}-byte budget; pass filter to narrow]`;
    while (outRows.length > 1 && utf8Bytes(outRows.join("\n")) + utf8Bytes(note) + 1 > maxBytes) {
      outRows.pop();
      omitted++;
    }
    const finalNote = `[... ${omitted} symbols omitted by ${maxBytes}-byte budget; pass filter to narrow]`;
    if (utf8Bytes(outRows.join("\n")) + utf8Bytes(finalNote) + 1 <= maxBytes) {
      outRows.push(finalNote);
    } else {
      const shortNote = `[... +${omitted} omitted]`;
      if (utf8Bytes(outRows.join("\n")) + utf8Bytes(shortNote) + 1 <= maxBytes) {
        outRows.push(shortNote);
      }
    }
  }
  const finalOut = outRows.join("\n");
  if (maxBytes !== undefined && utf8Bytes(finalOut) > maxBytes) {
    return clampText(finalOut, maxBytes);
  }
  return finalOut;
}
