import { formatAnchoredLine } from "../anchor-format.ts";
import { logicalSeparator, splitLines } from "../lines.ts";
import { FILE_BLOCK_SEPARATOR, type FilePlacement, joinFileBlocks } from "../output-layout.ts";
import { fitLines, type SourceRange } from "../slice-page.ts";
import { planSlices, type RenderedPlan, renderPlan } from "../slice.ts";
import { splitBudget, utf8Bytes } from "../text.ts";
import type { LocatedDef } from "./definitions.ts";

/** A definition and the file text its span refers to. */
export interface InlineDef {
  readonly def: LocatedDef;
  readonly source: string;
}

export interface BodyFormat {
  readonly anchors: boolean;
  readonly hashLen: number;
}

const BODY_HEADER = "\n\n=== DEFINITION BODIES ===\n";
/** Smallest share of the budget, in bytes, at which a file's bodies are still worth showing. */
const MIN_FILE_BYTES = 200;

/** The selected definitions of one text of a file. */
export interface FileBodies {
  readonly absPath: string;
  readonly displayPath: string;
  readonly source: string;
  readonly ranges: readonly BodyRange[];
}

interface BodyRange extends SourceRange {
  readonly label: string;
}

function isSameText(bodies: FileBodies, def: LocatedDef, source: string | undefined): boolean {
  return bodies.absPath === def.file.absPath && bodies.source === source;
}

/** Ranges per file text. Two locate passes can hold different texts of one file; each keeps its own block. */
export function groupByText(defs: readonly InlineDef[]): FileBodies[] {
  const groups: Array<FileBodies & { readonly ranges: BodyRange[] }> = [];
  for (const { def, source } of defs) {
    const { file, entry } = def;
    let group = groups.find((g) => isSameText(g, def, source));
    if (!group) {
      group = { absPath: file.absPath, displayPath: file.relPath, source, ranges: [] };
      groups.push(group);
    }
    const range = { start: entry.startLine, end: entry.endLine, label: entry.qualifiedName };
    const isKnown = group.ranges.some(
      ({ start, end, label }) =>
        start === range.start && end === range.end && label === range.label,
    );
    if (!isKnown) group.ranges.push(range);
  }
  return groups;
}

function overlaps(a: SourceRange, b: SourceRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function countOmitted(
  files: readonly FileBodies[],
  shownOf: (index: number) => readonly SourceRange[],
): number {
  return files.reduce((total, { ranges }, i) => {
    const shown = shownOf(i);
    return total + ranges.filter((range) => !shown.some((lines) => overlaps(lines, range))).length;
  }, 0);
}

function omittedBodiesNote(count: number): string {
  return `\n[... ${count} definition ${count === 1 ? "body" : "bodies"} omitted]`;
}

export async function renderBodies(
  files: readonly FileBodies[],
  format: BodyFormat,
  maxBytes: number,
  /** What `read_slice` may return for one file. */
  readSliceBytes: number,
): Promise<{
  readonly text: string;
  readonly files: readonly FilePlacement[];
  readonly omitted: number;
  readonly truncated: boolean;
}> {
  const count = files.reduce((total, file) => total + file.ranges.length, 0);
  if (count === 0) return { text: "", files: [], omitted: 0, truncated: false };
  const available = maxBytes - BODY_HEADER.length;

  // Measure every file first, so small ones leave their unused share to the larger ones.
  const plans =
    available > 0
      ? await Promise.all(
          files.map(({ absPath, ...bodies }) => planSlices(absPath, { ...bodies, ...format })),
        )
      : [];
  const full = plans.map((plan) => renderPlan(plan, available, readSliceBytes));
  const lengths = full.map((block) => (block.truncated ? Infinity : utf8Bytes(block.text)));
  const fullLength = lengths.reduce((total, length) => total + length, 0);
  const refit = (i: number, budget: number) =>
    budget === available || lengths[i] <= budget
      ? full[i]
      : renderPlan(plans[i], budget, readSliceBytes);

  const separators = (files.length - 1) * FILE_BLOCK_SEPARATOR.length;
  const blocks: RenderedPlan[] = [];
  if (fullLength <= available - separators) {
    blocks.push(...full);
  } else {
    let remaining = available - omittedBodiesNote(count).length;
    const sharedBudget = remaining - separators;
    if (sharedBudget >= files.length * MIN_FILE_BYTES) {
      for (const [i, share] of splitBudget(lengths, sharedBudget).entries())
        blocks.push(refit(i, share));
    } else {
      for (let i = 0; i < files.length && remaining >= MIN_FILE_BYTES; i++) {
        const block = refit(
          i,
          Math.max(MIN_FILE_BYTES, Math.floor(remaining / (files.length - i))),
        );
        blocks.push(block);
        remaining -= utf8Bytes(block.text) + FILE_BLOCK_SEPARATOR.length;
      }
    }
  }
  const omitted = countOmitted(files, (i) => blocks[i]?.shownRanges ?? []);
  const bodies = joinFileBlocks(blocks, BODY_HEADER);
  const note = omitted > 0 ? omittedBodiesNote(omitted) : "";
  const room = maxBytes - utf8Bytes(bodies.text);
  const compact = "\n[bodies…]";
  const suffix =
    note.length <= room
      ? note
      : utf8Bytes(compact) <= room
        ? compact
        : utf8Bytes("…") <= room
          ? "…"
          : "";
  return {
    text: `${bodies.text}${suffix}`,
    files: bodies.files,
    omitted,
    truncated: omitted > 0 || blocks.some((block) => block.truncated),
  };
}

/** Complete lines of one or more overlapping definitions. */
export interface BodyPage {
  readonly path: string;
  readonly start: number;
  /** Raw source lines from `start`. */
  readonly lines: readonly string[];
  /** Distinct selected definitions intersecting the complete lines on this page. */
  readonly definitionCount: number;
  /** The definitions go on after the last line. */
  readonly truncated: boolean;
}

export interface PagedBodies {
  readonly bodies: readonly BodyPage[];
  /** Selected definitions without any returned line. */
  readonly omitted: number;
  /** Index in `bodies` of the one that shows lines of `def` from the same file text. */
  readonly indexOf: (def: LocatedDef) => number | undefined;
}

/** Merge ranges that share lines. Definitions that only touch stay separate. */
function mergeOverlapping(ranges: readonly SourceRange[]): SourceRange[] {
  const merged: SourceRange[] = [];
  for (const { start, end } of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged.at(-1);
    if (last && start <= last.end)
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, end) };
    else merged.push({ start, end });
  }
  return merged;
}

/**
 * The same bodies as records, charging internal separators to the budget. Files share the budget, and a
 * definition that does not fit leaves the rest of its file's share to the ones after it.
 */
export function pageBodies(
  files: readonly FileBodies[],
  format: BodyFormat,
  maxBytes: number,
): PagedBodies {
  const sources = files.map(({ source, ranges }) => {
    const lines = splitLines(source);
    const lineBytes = (line: number) =>
      utf8Bytes(
        format.anchors
          ? formatAnchoredLine(line, lines[line - 1], format.hashLen)
          : lines[line - 1],
      );
    // Separators are ASCII, so their length is their size.
    const joinBytes = (prevLine: number) =>
      format.anchors ? 1 : logicalSeparator(lines[prevLine - 1]).length;
    const merged = mergeOverlapping(ranges).map(({ start, end }) => ({
      start,
      end: Math.min(end, lines.length),
    }));
    const bytes = merged.reduce(
      (total, range, i) =>
        total + (i > 0 ? 1 : 0) + fitLines(range, lineBytes, Infinity, joinBytes).used,
      0,
    );
    return { lines, lineBytes, joinBytes, merged, bytes };
  });

  const bodies: BodyPage[] = [];
  const shown: Array<SourceRange & { readonly fileIndex: number; readonly bodyIndex: number }> = [];
  let omitted = files.reduce((total, file) => total + file.ranges.length, 0);
  const shares = splitBudget(
    sources.map(({ bytes }) => bytes),
    maxBytes,
  );
  for (const [fileIndex, { lines, lineBytes, joinBytes, merged }] of sources.entries()) {
    let remaining = shares[fileIndex];
    let shownInFile = 0;
    for (const { start, end } of merged) {
      const gap = shownInFile > 0 ? 1 : 0;
      const { last, used } = fitLines({ start, end }, lineBytes, remaining - gap, joinBytes);
      if (last < start) continue;
      remaining -= gap + used;
      shownInFile++;
      const span = { start, end: last };
      const definitionCount = files[fileIndex].ranges.filter((range) =>
        overlaps(range, span),
      ).length;
      omitted -= definitionCount;
      shown.push({ ...span, fileIndex, bodyIndex: bodies.length });
      bodies.push({
        path: files[fileIndex].displayPath,
        definitionCount,
        start,
        lines: lines.slice(start - 1, last),
        truncated: last < end,
      });
    }
  }
  return {
    bodies,
    omitted,
    indexOf: (def) => {
      const fileIndex = files.findIndex((bodies) => isSameText(bodies, def, def.file.source));
      const span = { start: def.entry.startLine, end: def.entry.endLine };
      return shown.find((body) => body.fileIndex === fileIndex && overlaps(body, span))?.bodyIndex;
    },
  };
}
