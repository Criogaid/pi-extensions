import { formatAnchoredLine } from "./hash.ts";
import { findLocalDependencies, LOCAL_BUNDLE, supportsLocalBundle } from "./local-dependencies.ts";
import { DEFAULT_HASH_LEN, splitLines } from "./lines.ts";
import { MAX_OUTLINE_DEPTH, outlineFile } from "./outline.ts";
import { type FileFingerprint, readSourceSnapshot, type SourceSnapshot } from "./outline/cache.ts";
import { normalizeOperatorSpelling } from "./outline/names.ts";
import type { OutlineEntry } from "./outline/types.ts";
import type { FileLayout, SourceSpan } from "./output-layout.ts";
import { clampText } from "./text.ts";

export const SLICE_ANCHORED_NOTE = ", anchored";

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
  readonly maxChars?: number;
  readonly source?: string;
  /** Verified pre/post disk fingerprint paired with `source` so batch callers can reuse the AST cache safely. */
  readonly fingerprint?: FileFingerprint | null;
}

export interface ReadSliceResult {
  readonly path: string;
  readonly totalLines: number;
  readonly resolvedRanges: readonly LineRange[];
  /** Source lines present in `text`, including previews and excluding range labels. */
  readonly shownRanges: readonly LineRange[];
  readonly missingSymbols: readonly string[];
  readonly truncated: boolean;
  readonly text: string;
}

function validateRanges(ranges: readonly LineRange[], totalLines: number): void {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.start > r.end) {
      throw new Error(`ranges[${i}] is reversed: start (${r.start}) > end (${r.end}).`);
    }
    if (totalLines === 0 || r.start > totalLines) {
      throw new Error(
        `OFFSET_PAST_END: ranges[${i}] (L${r.start}-L${r.end}) starts past end of file (${totalLines} line${totalLines === 1 ? "" : "s"}).`,
      );
    }
  }
}

/** Intersect requested ranges with `[1, totalLines]` (never clamping a past-EOF start back onto EOF). */
function mergeRanges(ranges: readonly LineRange[], totalLines: number, contextLines: number): LineRange[] {
  if (ranges.length === 0 || totalLines === 0) return [];
  const intersected = ranges
    .map((r) => ({
      start: Math.max(1, r.start - contextLines),
      end: Math.min(totalLines, r.end + contextLines),
      label: r.label,
    }))
    .filter((r) => r.start <= r.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: LineRange[] = [];
  for (const r of intersected) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, r.end),
        label:
          prev.label && r.label && prev.label !== r.label
            ? `${prev.label}, ${r.label}`
            : prev.label ?? r.label,
      };
    } else {
      merged.push(r);
    }
  }
  return merged;
}

function excludeCoveredRanges(ranges: readonly LineRange[], covered: readonly LineRange[]): LineRange[] {
  const remaining: LineRange[] = [];
  for (const range of ranges) {
    let start = range.start;
    for (const existing of covered) {
      if (existing.end < start) continue;
      if (existing.start > range.end) break;
      if (existing.start > start) remaining.push({ ...range, start, end: existing.start - 1 });
      start = existing.end + 1;
    }
    if (start <= range.end) remaining.push({ ...range, start });
  }
  return remaining;
}

/**
 * Read multiple disjoint symbols and/or line ranges from one file in a single call,
 * with optional `@criogaid/pi-hashline-edit`-compatible `LINE#HASH§` anchors.
 */
export async function readSlice(
  filePath: string,
  options: ReadSliceOptions,
): Promise<ReadSliceResult> {
  const { file: _file, snapshot: _snapshot, ...result } = await readSliceWithLayout(filePath, options);
  return result;
}

export async function readSliceWithLayout(
  filePath: string,
  options: ReadSliceOptions,
): Promise<ReadSliceResult & { readonly file: FileLayout; readonly snapshot: SourceSnapshot }> {
  const displayPath = options.displayPath ?? filePath;
  const hasSymbols = Boolean(options.symbols && options.symbols.length > 0);
  const hasRanges = Boolean(options.ranges && options.ranges.length > 0);
  if (options.bundle && !hasSymbols) {
    throw new Error('read_slice bundle: "local" requires a non-empty symbols array.');
  }
  if (options.bundle && !supportsLocalBundle(filePath)) {
    throw new Error('read_slice bundle: "local" supports TypeScript and JavaScript files.');
  }
  if (!hasSymbols && !hasRanges && !options.wholeFile) {
    throw new Error("read_slice requires at least one entry in symbols or ranges.");
  }

  const snapshot: SourceSnapshot =
    options.source !== undefined
      ? { source: options.source, fingerprint: options.fingerprint ?? null }
      : readSourceSnapshot(filePath, displayPath);
  const { source, fingerprint: verifiedFingerprint } = snapshot;
  const lines = splitLines(source);
  const totalLines = lines.length;

  if (options.ranges) {
    validateRanges(options.ranges, totalLines);
  }

  const anchors = options.anchors ?? false;
  const hashLen = options.hashLen ?? DEFAULT_HASH_LEN;
  const contextLines = options.contextLines ?? 0;

  const requested: LineRange[] =
    !hasSymbols && !hasRanges && options.wholeFile && totalLines > 0
      ? [{ start: 1, end: totalLines }]
      : [...(options.ranges ?? [])];
  const missingSymbols: string[] = [];
  const dependencyRanges: LineRange[] = [];

  if (options.symbols && options.symbols.length > 0) {
    // Use MAX_OUTLINE_DEPTH so every depth outlineFile can emit (including deep namespaces/classes) is readable,
    // and pass verifiedFingerprint so disk reads hit/populate the fingerprint-validated AST cache safely.
    const outline = await outlineFile(filePath, {
      source,
      fingerprint: verifiedFingerprint,
      displayPath,
      maxDepth: MAX_OUTLINE_DEPTH,
    });
    const useOpNorm = outline.language !== "markdown";
    const selections = new Set<OutlineEntry>();
    for (const sym of options.symbols) {
      const normSym = useOpNorm ? normalizeOperatorSpelling(sym) : sym;
      const isQualified = useOpNorm && (sym.includes(".") || sym.includes("::"));
      let exact: typeof outline.entries;
      if (isQualified) {
        const direct = outline.entries.filter(
          (e) => e.qualifiedName === sym || normalizeOperatorSpelling(e.qualifiedName) === normSym,
        );
        exact =
          direct.length > 0
            ? direct
            : outline.entries.filter((e) => {
                if (e.qualifiedName.endsWith(`::${sym}`) || e.qualifiedName.endsWith(`.${sym}`)) return true;
                const normQ = normalizeOperatorSpelling(e.qualifiedName);
                return normQ.endsWith(`::${normSym}`) || normQ.endsWith(`.${normSym}`);
              });
      } else {
        // Unqualified queries (and Markdown headings, which never use `.`/`::` scope suffixes) match exact names only.
        exact = outline.entries.filter(
          (e) =>
            e.name === sym ||
            e.qualifiedName === sym ||
            (useOpNorm &&
              (normalizeOperatorSpelling(e.name) === normSym ||
                normalizeOperatorSpelling(e.qualifiedName) === normSym)),
        );
      }
      if (exact.length > 0) {
        for (const hit of exact) {
          selections.add(hit);
          requested.push({ start: hit.startLine, end: hit.endLine, label: hit.qualifiedName });
        }
      } else {
        missingSymbols.push(sym);
      }
    }
    if (options.bundle) {
      const dependencies = await findLocalDependencies(filePath, source, outline.entries, [...selections]);
      for (const entry of dependencies) {
        dependencyRanges.push({ start: entry.startLine, end: entry.endLine, label: entry.qualifiedName });
      }
    }
  }

  const primary = mergeRanges(requested, totalLines, contextLines);
  const dependencies = excludeCoveredRanges(mergeRanges(dependencyRanges, totalLines, 0), primary);
  const merged = [...primary, ...dependencies];
  const header = `${displayPath} · ${totalLines} lines (${merged.length} slice${merged.length === 1 ? "" : "s"}${anchors ? SLICE_ANCHORED_NOTE : ""})`;
  const chunks: string[] = [header];
  const chunkLines: Array<number | null> = [null];
  let used = header.length;
  let truncated = false;
  let cutNote: { readonly text: string; readonly maxChars: number } | undefined;
  let emittedLines = 0;
  const maxChars = options.maxChars;

  const missingReserve =
    maxChars !== undefined && missingSymbols.length > 0
      ? Math.min(48, `[missing symbols: ${missingSymbols.join(", ")}]`.length + 1)
      : 0;
  const budget =
    maxChars !== undefined
      ? { maxChars, contentMaxChars: Math.max(header.length, maxChars - missingReserve) }
      : null;

  outer: for (const r of merged) {
    const maxLabelChars = budget ? Math.min(120, Math.max(16, Math.floor(budget.maxChars * 0.25))) : 160;
    const labelStr = r.label ? ` (${clampText(r.label, maxLabelChars)})` : "";
    const section = r === dependencies[0] ? "=== LOCAL DEPENDENCIES ===\n" : "";
    const sliceHeader = `${section}--- L${r.start}-L${r.end}${labelStr} ---`;
    if (budget && emittedLines > 0 && used + sliceHeader.length + 1 > budget.contentMaxChars) {
      truncated = true;
      let firstOmitted = r.start;
      const makeBeforeNote = (lineNo: number, isPopped: boolean) =>
        `[... truncated ${isPopped ? "at" : "before"} L${lineNo} by ${budget.maxChars}c budget; narrow ranges or split calls]`;
      const makeShortNote = (lineNo: number, isPopped: boolean) =>
        `[... truncated ${isPopped ? "at" : "before"} L${lineNo}]`;
      let poppedAny = false;
      const fullNote = makeBeforeNote(firstOmitted, false);
      const shortNote = makeShortNote(firstOmitted, false);
      if (used + fullNote.length + 1 <= budget.contentMaxChars) {
        chunks.push(fullNote);
        chunkLines.push(null);
        used += fullNote.length + 1;
      } else if (used + shortNote.length + 1 <= budget.contentMaxChars) {
        chunks.push(shortNote);
        chunkLines.push(null);
        used += shortNote.length + 1;
      } else {
        // Reclaim trailing lines (and any now-empty slice header) so a truthful textual resume point always appears.
        while (
          chunks.length > 1 &&
          chunks.join("\n").length + makeShortNote(firstOmitted, poppedAny).length + 1 > budget.contentMaxChars
        ) {
          chunks.pop();
          const poppedLn = chunkLines.pop();
          if (typeof poppedLn === "number") {
            firstOmitted = poppedLn;
            poppedAny = true;
          }
          // Drop an orphaned slice header (`chunkLines[last] === null`) if all its lines were popped.
          while (chunks.length > 1 && chunkLines[chunkLines.length - 1] === null) {
            chunks.pop();
            chunkLines.pop();
          }
        }
        const finalFull = makeBeforeNote(firstOmitted, poppedAny);
        const finalShort = makeShortNote(firstOmitted, poppedAny);
        if (chunks.join("\n").length + finalFull.length + 1 <= budget.maxChars) {
          chunks.push(finalFull);
          chunkLines.push(null);
        } else if (chunks.join("\n").length + finalShort.length + 1 <= budget.maxChars) {
          chunks.push(finalShort);
          chunkLines.push(null);
        } else {
          cutNote = { text: finalShort, maxChars: budget.maxChars };
        }
        used = chunks.join("\n").length;
      }
      break outer;
    }
    chunks.push(sliceHeader);
    chunkLines.push(null);
    used += sliceHeader.length + 1;

    for (let ln = r.start; ln <= r.end; ln++) {
      const rawLine = lines[ln - 1];
      const displayLine = rawLine.includes("\r") ? rawLine.replace(/\r/g, "␍") : rawLine;
      // Omit per-line prefixes when anchors:false (matching Hashline read(anchors:false)) to save ~20-25% BPE tokens;
      // exact line bounds are already given in the `--- Lstart-Lend ---` slice header.
      const formatted = anchors ? formatAnchoredLine(ln, rawLine, hashLen) : displayLine;
      if (budget && used + formatted.length + 1 > budget.contentMaxChars) {
        truncated = true;
        if (emittedLines === 0) {
          // Single line exceeds the remaining slice budget: emit a strictly bounded preview + truthful recovery hint.
          const remainingLineBudget = Math.max(0, budget.contentMaxChars - used - 1);
          const prefixLen = formatted.length - displayLine.length;
          const note =
            prefixLen > 0
              ? `[... single line L${ln} is ${rawLine.length} chars (${formatted.length}c formatted, exceeds ${remainingLineBudget}c remaining in ${budget.maxChars}c budget); use bash/python to inspect full line]`
              : `[... single line L${ln} is ${rawLine.length} chars (exceeds ${remainingLineBudget}c remaining in ${budget.maxChars}c budget); use bash/python to inspect full line]`;
          const avail = budget.contentMaxChars - used - 1 - (note.length + 1);
          if (avail >= Math.max(8, prefixLen + 2)) {
            chunks.push(clampText(formatted, avail));
            chunkLines.push(ln);
          }
          if (chunks.join("\n").length + note.length + 1 <= budget.maxChars) {
            chunks.push(note);
            chunkLines.push(null);
          } else {
            const shortNote = `[... L${ln} (${formatted.length}c) exceeds ${remainingLineBudget}c remaining budget]`;
            if (chunks.join("\n").length + shortNote.length + 1 <= budget.maxChars) {
              chunks.push(shortNote);
              chunkLines.push(null);
            } else {
              cutNote = { text: `[... truncated at L${ln}]`, maxChars: budget.maxChars };
            }
          }
          used = chunks.join("\n").length;
        } else {
          // Prefer keeping already-emitted source lines with the compact notice before popping any source line.
          let firstOmitted = ln;
          const makeNote = (lineNo: number) =>
            `[... truncated at L${lineNo} by ${budget.maxChars}c budget; narrow ranges or split calls]`;
          const makeShortNote = (lineNo: number) => `[... truncated at L${lineNo}]`;
          if (chunks.join("\n").length + makeNote(firstOmitted).length + 1 <= budget.contentMaxChars) {
            chunks.push(makeNote(firstOmitted));
            chunkLines.push(null);
          } else if (chunks.join("\n").length + makeShortNote(firstOmitted).length + 1 <= budget.contentMaxChars) {
            chunks.push(makeShortNote(firstOmitted));
            chunkLines.push(null);
          } else {
            while (
              chunks.length > 2 &&
              chunks.join("\n").length + makeShortNote(firstOmitted).length + 1 > budget.contentMaxChars
            ) {
              chunks.pop();
              const poppedLn = chunkLines.pop();
              if (typeof poppedLn === "number") {
                firstOmitted = poppedLn;
              }
            }
            const finalNote = makeNote(firstOmitted);
            const shortNote = makeShortNote(firstOmitted);
            if (chunks.join("\n").length + finalNote.length + 1 <= budget.maxChars) {
              chunks.push(finalNote);
              chunkLines.push(null);
            } else if (chunks.join("\n").length + shortNote.length + 1 <= budget.maxChars) {
              chunks.push(shortNote);
              chunkLines.push(null);
            } else {
              cutNote = { text: shortNote, maxChars: budget.maxChars };
            }
          }
          used = chunks.join("\n").length;
        }
        break outer;
      }
      chunks.push(formatted);
      chunkLines.push(ln);
      used += formatted.length + 1;
      emittedLines++;
    }
  }

  if (cutNote && cutNote.text.length <= cutNote.maxChars) {
    // A long path or range label can crowd out the resume point.
    const headerBudget = cutNote.maxChars - cutNote.text.length - 1;
    chunks.length = 0;
    chunkLines.length = 0;
    if (headerBudget > 0) chunks.push(clampText(header, headerBudget));
    chunks.push(cutNote.text);
  }

  if (missingSymbols.length > 0) {
    used = chunks.join("\n").length;
    const fullLine = `[missing symbols: ${missingSymbols.join(", ")}]`;
    if (maxChars === undefined || used + fullLine.length + 1 <= maxChars) {
      chunks.push(fullLine);
    } else {
      truncated = true;
      const avail = maxChars - used - 1;
      const prefix = "[missing symbols: ";
      const minSummary = `[missing symbols: … (+${missingSymbols.length} more)]`;
      if (avail >= minSummary.length) {
        const shown: string[] = [];
        let rem = Math.max(0, avail - prefix.length - (`… (+${missingSymbols.length} more)]`.length + 2));
        for (const sym of missingSymbols) {
          const piece = shown.length === 0 ? sym : `, ${sym}`;
          if (piece.length <= rem) {
            shown.push(sym);
            rem -= piece.length;
          } else if (shown.length === 0 && rem > 4) {
            shown.push(clampText(sym, rem));
            break;
          } else {
            break;
          }
        }
        const omittedCount = missingSymbols.length - shown.length;
        const tail = omittedCount > 0 ? `${shown.length > 0 ? ", " : ""}… (+${omittedCount} more)` : "";
        chunks.push(`${prefix}${shown.join(", ")}${tail}]`);
      } else {
        const compact = `[missing: ${missingSymbols.length}]`;
        if (avail >= compact.length) {
          chunks.push(compact);
        }
      }
    }
  }

  let finalText = chunks.join("\n");
  if (maxChars !== undefined && finalText.length > maxChars) {
    truncated = true;
    finalText = clampText(finalText, maxChars);
  }

  const shownRanges: Array<{ start: number; end: number }> = [];
  const spans: Array<{ -readonly [Key in keyof SourceSpan]: SourceSpan[Key] }> = [];
  let offset = 0;
  for (const [index, line] of chunkLines.entries()) {
    const start = offset;
    const end = start + chunks[index].length;
    offset = end + 1;
    if (line === null) continue;

    const last = shownRanges.at(-1);
    if (last && line === last.end + 1) last.end = line;
    else shownRanges.push({ start: line, end: line });

    const previous = spans.at(-1);
    // Slice headers separate ranges, so adjacent source rows come from the same line loop.
    if (previous && start === previous.end + 1) {
      previous.end = end;
      previous.lastLine = line;
    } else {
      spans.push({ start, end, firstLine: line, lastLine: line });
    }
  }

  return {
    path: displayPath,
    totalLines,
    resolvedRanges: merged,
    shownRanges,
    missingSymbols,
    truncated,
    text: finalText,
    file: { path: displayPath, source: { anchors, spans } },
    snapshot,
  };
}
