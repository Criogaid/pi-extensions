import { CodeMapError } from "./errors.ts";
import { formatAnchoredLine, formatLineContent } from "./hash.ts";
import { DEFAULT_HASH_LEN, logicalSeparator, splitLines } from "./lines.ts";
import {
  findLocalDependencies,
  type LOCAL_BUNDLE,
  supportsLocalBundle,
} from "./local-dependencies.ts";
import { MAX_OUTLINE_DEPTH, outlineFile } from "./outline.ts";
import { type FileFingerprint, readSourceSnapshot, type SourceSnapshot } from "./outline/cache.ts";
import { normalizeOperatorSpelling } from "./outline/names.ts";
import type { OutlineEntry } from "./outline/types.ts";
import type { FileLayout } from "./output-layout.ts";
import {
  pageSlices,
  type PlannedSlice,
  type SlicePage,
  symbolKey,
  type SymbolSpan,
} from "./slice-page.ts";
import { renderSlices, type SliceText } from "./slice-text.ts";
import { utf8Bytes } from "./text.ts";

/** UTF-16 code units one `read_slice` call returns: for the whole call as text, for each file as script data. */
/** What one read_slice call returns at most, in UTF-8 bytes, when the context window is unknown. */
export const SLICE_PAGE_BYTES = 32_000;

export interface LineRange {
  readonly start: number;
  readonly end: number;
  readonly label?: string;
}

export interface ReadSliceOptions {
  readonly displayPath?: string;
  readonly ranges?: readonly LineRange[];
  readonly symbols?: readonly string[];
  readonly bundle?: typeof LOCAL_BUNDLE;
  /** When true and neither symbols nor ranges are given, read the whole file `[1, totalLines]` within budget. */
  readonly wholeFile?: boolean;
  /** Emit `@criogaid/pi-hashline-edit`-compatible `LINE#HASH§` prefixes. Defaults to false. */
  readonly anchors?: boolean;
  readonly hashLen?: number;
  readonly contextLines?: number;
  readonly maxBytes?: number;
  readonly source?: string;
  /** Verified pre/post disk fingerprint paired with `source` so callers can reuse the AST cache safely. */
  readonly fingerprint?: FileFingerprint | null;
}

export interface ReadSliceResult {
  readonly path: string;
  readonly totalLines: number;
  readonly resolvedRanges: readonly LineRange[];
  /** Source lines shown completely in `text`. A preview of a long line counts as unread. */
  readonly shownRanges: readonly LineRange[];
  readonly missingSymbols: readonly string[];
  readonly truncated: boolean;
  readonly text: string;
}

/** The slices of one file snapshot. Text and script data are both built from it, each within its own budget. */
export interface SlicePlan {
  readonly path: string;
  readonly lines: readonly string[];
  readonly anchors: boolean;
  readonly hashLen: number;
  /** Requested slices, in line order. */
  readonly primary: readonly PlannedSlice[];
  /** Local dependencies outside `primary`, in line order. */
  readonly dependencies: readonly PlannedSlice[];
  readonly missingSymbols: readonly string[];
}

function validateRanges(ranges: readonly LineRange[], totalLines: number): void {
  for (const [i, { start, end }] of ranges.entries()) {
    if (start > end) {
      throw new CodeMapError(
        "INVALID_ARGUMENTS",
        `ranges[${i}] is reversed: start (${start}) > end (${end}).`,
      );
    }
    if (start > totalLines) {
      throw new CodeMapError(
        "OFFSET_PAST_END",
        `ranges[${i}] (L${start}-L${end}) starts past end of file (${totalLines} line${totalLines === 1 ? "" : "s"}).`,
      );
    }
  }
}

function symbolSlice(entry: OutlineEntry): PlannedSlice {
  const { qualifiedName: name, startLine: start, endLine: end } = entry;
  return { start, end, label: name, symbols: [{ name, start, end }] };
}

/** Symbols of two merged slices, each span once, in source order. */
function mergeSymbols(a: readonly SymbolSpan[], b: readonly SymbolSpan[]): readonly SymbolSpan[] {
  if (b.length === 0) return a;
  const spans = new Map([...a, ...b].map((span) => [symbolKey(span), span]));
  return [...spans.values()].sort((x, y) => x.start - y.start || x.end - y.end);
}

/** Intersect requested ranges with `[1, totalLines]` (never clamping a past-EOF start back onto EOF). */
function mergeRanges(
  ranges: readonly PlannedSlice[],
  totalLines: number,
  contextLines: number,
): PlannedSlice[] {
  const intersected = ranges
    .map((r) => ({
      ...r,
      start: Math.max(1, r.start - contextLines),
      end: Math.min(totalLines, r.end + contextLines),
    }))
    .filter((r) => r.start <= r.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: PlannedSlice[] = [];
  for (const r of intersected) {
    const prev = merged.at(-1);
    if (prev && r.start <= prev.end + 1) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, r.end),
        label:
          prev.label && r.label && prev.label !== r.label
            ? `${prev.label}, ${r.label}`
            : (prev.label ?? r.label),
        symbols: mergeSymbols(prev.symbols, r.symbols),
      };
    } else {
      merged.push(r);
    }
  }
  return merged;
}

function excludeCoveredRanges(
  ranges: readonly PlannedSlice[],
  covered: readonly PlannedSlice[],
): PlannedSlice[] {
  const uncovered: PlannedSlice[] = [];
  const add = (range: PlannedSlice, start: number, end: number) => {
    uncovered.push({
      ...range,
      start,
      end,
      symbols: range.symbols.filter((s) => s.start <= end && start <= s.end),
    });
  };
  for (const range of ranges) {
    let start = range.start;
    for (const existing of covered) {
      if (existing.end < start) continue;
      if (existing.start > range.end) break;
      if (existing.start > start) add(range, start, existing.start - 1);
      start = existing.end + 1;
    }
    if (start <= range.end) add(range, start, range.end);
  }
  return uncovered;
}

function findSymbol(
  entries: readonly OutlineEntry[],
  sym: string,
  isMarkdown: boolean,
): readonly OutlineEntry[] {
  // Markdown headings never use `.`/`::` scope suffixes and match exact names only.
  if (isMarkdown) return entries.filter((e) => e.name === sym || e.qualifiedName === sym);

  const normSym = normalizeOperatorSpelling(sym);
  if (!sym.includes(".") && !sym.includes("::")) {
    return entries.filter(
      (e) =>
        e.name === sym ||
        e.qualifiedName === sym ||
        normalizeOperatorSpelling(e.name) === normSym ||
        normalizeOperatorSpelling(e.qualifiedName) === normSym,
    );
  }
  const direct = entries.filter(
    (e) => e.qualifiedName === sym || normalizeOperatorSpelling(e.qualifiedName) === normSym,
  );
  if (direct.length > 0) return direct;
  return entries.filter((e) => {
    if (e.qualifiedName.endsWith(`::${sym}`) || e.qualifiedName.endsWith(`.${sym}`)) return true;
    const normQ = normalizeOperatorSpelling(e.qualifiedName);
    return normQ.endsWith(`::${normSym}`) || normQ.endsWith(`.${normSym}`);
  });
}

/** Read one snapshot of a file and resolve the requested symbols, ranges and local dependencies against it. */
export async function planSlices(
  filePath: string,
  options: Omit<ReadSliceOptions, "maxBytes">,
): Promise<SlicePlan> {
  const displayPath = options.displayPath ?? filePath;
  const symbols = options.symbols ?? [];
  const ranges = options.ranges ?? [];
  if (options.bundle && symbols.length === 0) {
    throw new CodeMapError(
      "INVALID_ARGUMENTS",
      'read_slice bundle: "local" requires a non-empty symbols array.',
    );
  }
  if (options.bundle && !supportsLocalBundle(filePath)) {
    throw new CodeMapError(
      "INVALID_ARGUMENTS",
      'read_slice bundle: "local" supports TypeScript and JavaScript files.',
    );
  }
  const isWholeFile = symbols.length === 0 && ranges.length === 0;
  if (isWholeFile && !options.wholeFile) {
    throw new CodeMapError(
      "INVALID_ARGUMENTS",
      "read_slice requires at least one entry in symbols or ranges.",
    );
  }

  const snapshot: SourceSnapshot =
    options.source !== undefined
      ? { source: options.source, fingerprint: options.fingerprint ?? null }
      : readSourceSnapshot(filePath, displayPath);
  const { source, fingerprint } = snapshot;
  const lines = splitLines(source);
  validateRanges(ranges, lines.length);

  const requested: PlannedSlice[] = isWholeFile
    ? [{ start: 1, end: lines.length, symbols: [] }]
    : ranges.map(({ start, end, label }) => ({ start, end, label, symbols: [] }));
  const missingSymbols: string[] = [];
  let dependencies: readonly PlannedSlice[] = [];
  if (symbols.length > 0) {
    // Use MAX_OUTLINE_DEPTH so every depth outlineFile can emit (including deep namespaces/classes) is readable,
    // and pass the verified fingerprint so disk reads hit/populate the fingerprint-validated AST cache safely.
    const outline = await outlineFile(filePath, {
      source,
      fingerprint,
      displayPath,
      maxDepth: MAX_OUTLINE_DEPTH,
    });
    const selections = new Set<OutlineEntry>();
    for (const sym of symbols) {
      const hits = findSymbol(outline.entries, sym, outline.language === "markdown");
      if (hits.length === 0) missingSymbols.push(sym);
      for (const hit of hits) {
        selections.add(hit);
        requested.push(symbolSlice(hit));
      }
    }
    if (options.bundle) {
      const entries = await findLocalDependencies(filePath, source, outline.entries, [
        ...selections,
      ]);
      dependencies = mergeRanges(entries.map(symbolSlice), lines.length, 0);
    }
  }

  const primary = mergeRanges(requested, lines.length, options.contextLines ?? 0);
  return {
    path: displayPath,
    lines,
    anchors: options.anchors ?? false,
    hashLen: options.hashLen ?? DEFAULT_HASH_LEN,
    primary,
    dependencies: excludeCoveredRanges(dependencies, primary),
    missingSymbols,
  };
}

function displayLine({ lines }: SlicePlan, line: number): string {
  return formatLineContent(lines[line - 1]);
}

/** One source line as text, with its edit anchor when the plan asks for anchors. */
function formatLine(plan: SlicePlan, line: number): string {
  // Omit per-line prefixes when anchors:false (matching Hashline read(anchors:false)) to save ~20-25% BPE tokens;
  // exact line bounds are already given in the `--- Lstart-Lend ---` slice header.
  return plan.anchors
    ? formatAnchoredLine(line, plan.lines[line - 1], plan.hashLen)
    : displayLine(plan, line);
}

/** The model-facing text of a plan within `maxBytes`. */
export function renderPlan(
  plan: SlicePlan,
  maxBytes?: number,
  /** What a call for this file alone may return. */
  pageBytes = SLICE_PAGE_BYTES,
): ReadSliceResult & { readonly file: FileLayout } {
  const { text, shownRanges, spans, truncated }: SliceText = renderSlices(
    {
      ...plan,
      totalLines: plan.lines.length,
      formatLine: (line) => formatLine(plan, line),
      rawLine: (line) => plan.lines[line - 1],
    },
    { maxBytes: maxBytes ?? Infinity, pageBytes },
  );
  return {
    path: plan.path,
    totalLines: plan.lines.length,
    resolvedRanges: [...plan.primary, ...plan.dependencies].map(
      ({ symbols: _symbols, ...range }) => range,
    ),
    shownRanges,
    missingSymbols: plan.missingSymbols,
    truncated,
    text,
    file: { path: plan.path, source: { anchors: plan.anchors, spans } },
  };
}

/** The script-facing rows of a plan: complete lines only, up to `maxBytes` counted as the rows would be delivered. */
export function pagePlan(plan: SlicePlan, maxBytes = SLICE_PAGE_BYTES): SlicePage {
  // Separators are ASCII, so their length is their size.
  const joinBytes = (prevLine: number) =>
    plan.anchors ? 1 : logicalSeparator(plan.lines[prevLine - 1]).length;
  return pageSlices(
    plan.primary,
    plan.dependencies,
    (line) => utf8Bytes(formatLine(plan, line)),
    maxBytes,
    joinBytes,
  );
}

/**
 * Read multiple disjoint symbols and/or line ranges from one file in a single call,
 * with optional `@criogaid/pi-hashline-edit`-compatible `LINE#HASH§` anchors.
 */
export async function readSlice(
  filePath: string,
  options: ReadSliceOptions,
): Promise<ReadSliceResult> {
  const { file: _file, ...result } = await readSliceWithLayout(filePath, options);
  return result;
}

export async function readSliceWithLayout(
  filePath: string,
  options: ReadSliceOptions,
): Promise<ReadSliceResult & { readonly file: FileLayout }> {
  const { maxBytes, ...request } = options;
  return renderPlan(await planSlices(filePath, request), maxBytes);
}
