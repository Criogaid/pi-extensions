import { CR_DISPLAY_NOTE, formatLineContent } from "./hash.ts";
import type { SourceSpan } from "./output-layout.ts";
import type { PlannedSlice, SourceRange } from "./slice-page.ts";
import { clampText } from "./text.ts";

export const SLICE_ANCHORED_NOTE = ", anchored";

const MAX_LABEL_CHARS = 120;
const MAX_UNBUDGETED_LABEL_CHARS = 160;
/** Characters kept free for a missing-symbols line that is longer than this. */
const MISSING_RESERVE_CHARS = 48;
/** Shortest preview of a long line worth showing. */
const MIN_PREVIEW_CHARS = 8;

interface SliceSource {
  readonly path: string;
  readonly totalLines: number;
  readonly anchors: boolean;
  readonly primary: readonly PlannedSlice[];
  readonly dependencies: readonly PlannedSlice[];
  readonly missingSymbols: readonly string[];
  readonly formatLine: (line: number) => string;
  readonly rawLine: (line: number) => string;
}

interface SliceBudget {
  readonly maxChars: number;
  /** What a call for this file alone may return, to tell a long line from a small share of a batch. */
  readonly pageChars: number;
}

export interface SliceText {
  readonly text: string;
  /** Lines shown completely, in output order. */
  readonly shownRanges: readonly SourceRange[];
  readonly spans: readonly SourceSpan[];
  readonly truncated: boolean;
}

interface Chunk {
  readonly text: string;
  /** Set for complete source lines only. */
  readonly line?: number;
}

/** Where a source line sits in the plan and, once emitted, in the output. */
interface Row {
  readonly sliceIndex: number;
  readonly line: number;
  /** Number of chunks through this row. */
  readonly chunkCount: number;
  /** Output length through this row. */
  readonly endChars: number;
}

function formatRange({ start, end }: SourceRange): string {
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

function listRanges(ranges: readonly SourceRange[], maxChars: number): string {
  let text = "";
  for (const [i, range] of ranges.entries()) {
    const piece = i === 0 ? formatRange(range) : `, ${formatRange(range)}`;
    if (i > 0 && text.length + piece.length > maxChars)
      return `${text}, +${ranges.length - i} more`;
    text += piece;
  }
  return text;
}

/** The missing-symbols line in at most `maxChars`, naming as many symbols as fit. Empty when nothing fits. */
function fitMissingSymbols(names: readonly string[], maxChars: number): string {
  const full = `[missing symbols: ${names.join(", ")}]`;
  if (full.length <= maxChars) return full;
  const compact = `[missing: ${names.length}]`;
  if (maxChars < `[missing symbols: … (+${names.length} more)]`.length)
    return compact.length <= maxChars ? compact : "";

  const prefix = "[missing symbols: ";
  const shown: string[] = [];
  let remaining = Math.max(0, maxChars - prefix.length - (`… (+${names.length} more)]`.length + 2));
  for (const name of names) {
    const piece = shown.length === 0 ? name : `, ${name}`;
    if (piece.length > remaining) {
      if (shown.length === 0 && remaining > 4) shown.push(clampText(name, remaining));
      break;
    }
    shown.push(name);
    remaining -= piece.length;
  }
  const omitted = names.length - shown.length;
  const tail = omitted > 0 ? `${shown.length > 0 ? ", " : ""}… (+${omitted} more)` : "";
  return `${prefix}${shown.join(", ")}${tail}]`;
}

/** Everything from `row` on, as the continuation a later call can pass in `ranges`. */
function describeRemaining(
  slices: readonly PlannedSlice[],
  primaryCount: number,
  { sliceIndex, line }: Row,
  maxChars: number,
): string {
  const rest = slices.map(({ start, end }, i) => ({ start: i === sliceIndex ? line : start, end }));
  const primary = rest.slice(sliceIndex, Math.max(sliceIndex, primaryCount));
  const dependencies = rest.slice(Math.max(sliceIndex, primaryCount));
  const listChars = Math.floor(maxChars / 8);
  return [
    ...(primary.length > 0 ? [`remaining: ${listRanges(primary, listChars)}`] : []),
    ...(dependencies.length > 0
      ? [`remainingDependencies: ${listRanges(dependencies, listChars)}`]
      : []),
  ].join("; ");
}

function layoutOf(chunks: readonly Chunk[]): Pick<SliceText, "shownRanges" | "spans"> {
  const shownRanges: Array<{ start: number; end: number }> = [];
  const spans: Array<{ -readonly [Key in keyof SourceSpan]: SourceSpan[Key] }> = [];
  let offset = 0;
  for (const { text, line } of chunks) {
    const start = offset;
    const end = start + text.length;
    offset = end + 1;
    if (line === undefined) continue;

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
  return { shownRanges, spans };
}

/** Lay out a plan as text. Over budget, whole lines are dropped from the end and the rest is listed as remaining. */
export function renderSlices(source: SliceSource, { maxChars, pageChars }: SliceBudget): SliceText {
  const { primary, dependencies, missingSymbols } = source;
  const slices = [...primary, ...dependencies];
  const anchoredNote = source.anchors ? SLICE_ANCHORED_NOTE : "";
  const header = `${source.path} · ${source.totalLines} lines (${slices.length} slice${slices.length === 1 ? "" : "s"}${anchoredNote})`;
  const maxLabelChars = Number.isFinite(maxChars)
    ? Math.min(MAX_LABEL_CHARS, Math.max(16, Math.floor(maxChars * 0.25)))
    : MAX_UNBUDGETED_LABEL_CHARS;
  const sliceHeader = (index: number): string => {
    const { start, end, label } = slices[index];
    const section = index === primary.length ? "=== LOCAL DEPENDENCIES ===\n" : "";
    return `${section}--- L${start}-L${end}${label ? ` (${clampText(label, maxLabelChars)})` : ""} ---`;
  };

  const chunks: Chunk[] = [{ text: header }];
  const rows: Row[] = [];
  // Charge the header note to the first affected row so dropping that row frees the space.
  let firstCrChunk: number | undefined;
  let used = header.length;
  let overflowed = used > maxChars;
  for (let i = 0; i < slices.length && !overflowed; i++) {
    const text = sliceHeader(i);
    chunks.push({ text });
    used += text.length + 1;
    for (let line = slices[i].start; line <= slices[i].end && !overflowed; line++) {
      const lineText = source.formatLine(line);
      if (firstCrChunk === undefined && source.rawLine(line).includes("\r")) {
        firstCrChunk = chunks.length;
        used += CR_DISPLAY_NOTE.length;
      }
      chunks.push({ text: lineText, line });
      used += lineText.length + 1;
      rows.push({ sliceIndex: i, line, chunkCount: chunks.length, endChars: used });
      overflowed = used > maxChars;
    }
  }

  const missing =
    missingSymbols.length > 0 ? `[missing symbols: ${missingSymbols.join(", ")}]` : "";
  const missingChars = missing ? missing.length + 1 : 0;
  const finish = (kept: readonly Chunk[], isCut: boolean): SliceText => {
    if (firstCrChunk !== undefined && kept[firstCrChunk]?.line !== undefined) {
      kept = [{ text: header + CR_DISPLAY_NOTE }, ...kept.slice(1)];
    }
    const body = kept.map((chunk) => chunk.text).join("\n");
    const note = missing ? fitMissingSymbols(missingSymbols, maxChars - body.length - 1) : "";
    return {
      text: note ? `${body}\n${note}` : body,
      ...layoutOf(kept),
      truncated: isCut || note !== missing,
    };
  };
  if (!overflowed && (used + missingChars <= maxChars || rows.length === 0))
    return finish(chunks, false);

  const room = maxChars - Math.min(missingChars, MISSING_RESERVE_CHARS);
  if (!overflowed && used <= room) return finish(chunks, false);

  // Drop whole lines until the notice fits. Naming every remaining range comes before keeping one more line.
  const shortNote = ({ line }: Row) => `[... truncated at L${line}]`;
  const fullNote = (row: Row) =>
    `[... truncated at L${row.line} by ${maxChars}c budget; ${describeRemaining(slices, primary.length, row, maxChars)}; read these as ranges with contextLines:0]`;
  for (const note of [fullNote, shortNote]) {
    for (let next = rows.length - 1; next > 0; next--) {
      const { endChars, chunkCount } = rows[next - 1];
      if (endChars > room) continue;
      const text = note(rows[next]);
      if (endChars + text.length + 1 <= room)
        return finish([...chunks.slice(0, chunkCount), { text }], true);
    }
  }

  // Not even the first line fits beside the notice.
  if (slices.length === 0)
    return { text: clampText(header, maxChars), shownRanges: [], spans: [], truncated: true };
  const first = rows[0] ?? { sliceIndex: 0, line: slices[0].start, chunkCount: 0, endChars: 0 };
  const firstHeader = sliceHeader(first.sliceIndex);
  const line = source.rawLine(first.line);
  const formattedChars = source.formatLine(first.line).length;
  const base = `${header}\n${firstHeader}`;
  const available = Math.max(0, room - base.length - 1);
  const remaining = describeRemaining(slices, primary.length, first, maxChars);
  const size = `single line L${first.line} is ${line.length} chars`;
  const reason =
    formattedChars > available
      ? `${size} (${formattedChars}c formatted, exceeds ${available}c remaining in ${maxChars}c budget)`
      : `${size} and leaves no space for the continuation`;
  // Only the formatted line itself can exceed a full page. A long path, labels or a
  // small batch share can crowd it out of this display without making the line too long.
  const advice =
    formattedChars > pageChars
      ? "use bash/python to inspect the full line"
      : base.length + 1 + formattedChars > pageChars
        ? "use read for this line"
        : "read just this range in a separate call";
  for (const note of [
    `[... ${reason}; ${advice}; ${remaining}]`,
    `[... truncated at L${first.line}, ${size}]`,
  ]) {
    if (base.length + note.length + 1 > room) continue;
    const prefix = `${first.line} [preview] `;
    const previewChars = room - base.length - note.length - 2 - prefix.length;
    let preview = previewChars < line.length ? clampText(line, previewChars) : "";
    if (preview.includes("\r")) preview = clampText(line, previewChars - CR_DISPLAY_NOTE.length);
    if (preview.length < MIN_PREVIEW_CHARS) preview = "";
    const displayHeader = preview.includes("\r") ? header + CR_DISPLAY_NOTE : header;
    return finish(
      [
        { text: displayHeader },
        { text: firstHeader },
        ...(preview ? [{ text: prefix + formatLineContent(preview) }] : []),
        { text: note },
      ],
      true,
    );
  }
  // A long path or range label can crowd out the resume point.
  const note = shortNote(first);
  if (note.length > maxChars)
    return { text: clampText(header, maxChars), shownRanges: [], spans: [], truncated: true };
  const headerChars = maxChars - note.length - 1;
  return finish(
    [...(headerChars > 0 ? [{ text: clampText(header, headerChars) }] : []), { text: note }],
    true,
  );
}
