/**
 * Bounded edit failure facts for the error record: anchor failures with their
 * recovery candidates or observed rows, and nearby rows for those candidates.
 *
 * A failure entry states what was cited and what the search found. Neighborhoods
 * add observations around shifted and ambiguous candidates. Each list has its
 * own byte budget and an explicit omission count. The recovery instruction is
 * the report's `next`, derived from the code in core/report-facts.ts.
 *
 * @module pi-hashline-edit/pi
 */

import { type AnchorFormatter, displayCarriageReturns, ROW_SEPARATOR } from "./anchor-format.ts";
import { splitLines } from "../core/lines.ts";
import type { AnchorFailure } from "../core/types.ts";
import { mergeRanges } from "../core/ranges.ts";
import { HashlineError } from "../core/errors.ts";
import { formatByteSize, leadingEntriesWithin, type OutputBudgets } from "./budgets.ts";
import type { AnchorFailureFact, ErrorFacts } from "../core/report-facts.ts";
import type { AnchorRecovery } from "./report-schema.ts";

type MismatchFacts = ErrorFacts<"ANCHOR_MISMATCH">;

type RecoveryEntry = AnchorRecovery["failures"][number];
type RecoveryRow = [string, string];

export class AnchorMismatchError extends HashlineError<"ANCHOR_MISMATCH"> {
  readonly recovery: AnchorRecovery;
  readonly displayedCR: boolean;
  constructor(facts: MismatchFacts, recovery: AnchorRecovery, displayedCR: boolean) {
    super("ANCHOR_MISMATCH", "Anchors did not match the current file.", { facts });
    this.recovery = recovery;
    this.displayedCR = displayedCR;
  }
}

function displayRow([anchor, content]: RecoveryRow): string {
  return anchor + ROW_SEPARATOR + displayCarriageReturns(content);
}

function displayFailure(entry: RecoveryEntry): AnchorFailureFact {
  if ("observed" in entry) return { ...entry, observed: displayRow(entry.observed) };
  if ("content" in entry) return { ...entry, content: displayCarriageReturns(entry.content) };
  return entry;
}

const CONTEXT_RADIUS = 3;

/** Keep complete observation rows in contiguous neighborhoods, lowest lines first. */
function collectNeighborhoods<Row extends RecoveryRow | string>(
  lines: readonly string[],
  candidateLines: ReadonlySet<number>,
  shownLines: ReadonlySet<number>,
  anchors: AnchorFormatter,
  budget: OutputBudgets,
  format: (row: RecoveryRow) => Row,
  onShown?: (content: string) => void,
): { candidateNeighborhoods?: { lines: string; rows: Row[] }[]; omittedNeighborhoodRows?: number } {
  if (candidateLines.size === 0) return {};
  const windows = mergeRanges(
    Array.from(candidateLines, (line) => [
      Math.max(1, line - CONTEXT_RADIUS),
      Math.min(lines.length, line + CONTEXT_RADIUS) + 1,
    ]),
  );
  let total = 0;
  const groups: { lines: string; rows: Row[] }[] = [];
  let first = 0;
  let previous = -1;
  let shown = 0;
  let bytes = Buffer.byteLength("[]");

  for (const [start, end] of windows) {
    for (let line = start; line < end; line++) {
      if (shownLines.has(line)) continue;
      total++;
      const content = lines[line - 1];
      const row: RecoveryRow = [anchors.anchor(line, content), content];
      // Neighborhoods cannot bypass the candidate's complete-row limit.
      if (candidateLines.has(line) && Buffer.byteLength(displayRow(row)) > budget.fieldBytes)
        continue;
      const text = format(row);
      const group = line === previous + 1 ? groups.at(-1) : undefined;
      const range = `${group ? first : line}-${line}`;
      const overhead = group
        ? 1 + range.length - group.lines.length // Row comma and change in the ASCII range.
        : Number(groups.length > 0) + Buffer.byteLength(JSON.stringify({ lines: range, rows: [] }));
      const added = Buffer.byteLength(JSON.stringify(text)) + overhead;
      if (bytes + added > budget.blockBytes) continue;
      onShown?.(content);
      if (group) {
        group.rows.push(text);
        group.lines = range;
      } else {
        groups.push({ lines: range, rows: [text] });
        first = line;
      }
      previous = line;
      shown++;
      bytes += added;
    }
  }
  if (total === 0) return {};
  const omitted = total - shown;
  return {
    candidateNeighborhoods: groups,
    ...(omitted ? { omittedNeighborhoodRows: omitted } : {}),
  };
}

/** One failure entry: what was cited, then what the search found or what the cited line holds. */
function failureEntry(
  f: AnchorFailure,
  anchors: AnchorFormatter,
  currentLines: readonly string[],
  budget: OutputBudgets,
): RecoveryEntry {
  const rowTooLarge = `row exceeds ${formatByteSize(budget.fieldBytes)}`;
  const cited = {
    field: `steps[${f.opIndex}].${f.which}`,
    action: f.op,
    cited: anchors.reference(f.cited.line, f.cited.hash),
  };
  switch (f.recovery.kind) {
    case "found": {
      const { newLine, newHash } = f.recovery;
      const shifted = {
        ...cited,
        result: "shifted" as const,
        candidate: anchors.reference(newLine, newHash),
      };
      const content = currentLines[newLine - 1];
      // Count the full row against the field budget, including the anchor in `candidate`.
      return Buffer.byteLength(anchors.row(newLine, content), "utf8") <= budget.fieldBytes
        ? { ...shifted, content }
        : { ...shifted, notShown: rowTooLarge };
    }
    case "ambiguous": {
      const { candidates, omittedCandidates } = f.recovery;
      return {
        ...cited,
        result: "ambiguous",
        candidates: candidates.map((candidate) =>
          anchors.reference(candidate.line, candidate.hash),
        ),
        ...(omittedCandidates > 0 ? { omittedCandidates } : {}),
      };
    }
    case "none": {
      const unresolved = { ...cited, result: "unresolved" as const };
      const content = currentLines[f.cited.line - 1];
      if (content === undefined) return { ...unresolved, notShown: "cited line is out of range" };
      const observed: RecoveryRow = [anchors.anchor(f.cited.line, content), content];
      return Buffer.byteLength(displayRow(observed)) <= budget.fieldBytes
        ? { ...unresolved, observed }
        : { ...unresolved, notShown: rowTooLarge };
    }
  }
}

/** Classify a batch's anchor failures; each entry's rows fit the field budget, and the report layer bounds the list. */
export function describeEditFailure(
  currentText: string,
  failures: readonly AnchorFailure[],
  anchors: AnchorFormatter,
  budget: OutputBudgets,
): HashlineError<"ANCHOR_MISMATCH"> {
  const currentLines = splitLines(currentText);
  const raw = failures.map((failure) => failureEntry(failure, anchors, currentLines, budget));
  const entries = raw.map(displayFailure);
  const visibleEntries = leadingEntriesWithin(entries, budget.blockBytes);
  const scriptEntries = leadingEntriesWithin(raw, budget.blockBytes);
  let displayedCR = false;
  const candidateLines = new Set<number>();
  const shownLines = new Set<number>();
  const scriptShown = new Set<number>();
  for (const [index, { recovery, cited }] of failures.entries()) {
    const entry = visibleEntries[index];
    const script = scriptEntries[index];
    switch (recovery.kind) {
      case "found":
        candidateLines.add(recovery.newLine);
        if (entry && "content" in entry) {
          shownLines.add(recovery.newLine);
          displayedCR ||= currentLines[recovery.newLine - 1].includes("\r");
        }
        if (script && "content" in script) scriptShown.add(recovery.newLine);
        break;
      case "ambiguous":
        for (const { line } of recovery.candidates) {
          candidateLines.add(line);
        }
        break;
      case "none":
        if (entry && "observed" in entry) {
          shownLines.add(cited.line);
          displayedCR ||= currentLines[cited.line - 1].includes("\r");
        }
        if (script && "observed" in script) scriptShown.add(cited.line);
        break;
    }
  }
  return new AnchorMismatchError(
    {
      failures: entries,
      ...collectNeighborhoods(
        currentLines,
        candidateLines,
        shownLines,
        anchors,
        budget,
        displayRow,
        (content) => {
          displayedCR ||= content.includes("\r");
        },
      ),
    },
    {
      failures: scriptEntries,
      ...(raw.length > scriptEntries.length
        ? { omittedFailures: raw.length - scriptEntries.length }
        : {}),
      ...collectNeighborhoods(
        currentLines,
        candidateLines,
        scriptShown,
        anchors,
        budget,
        (row) => row,
      ),
    },
    displayedCR,
  );
}
