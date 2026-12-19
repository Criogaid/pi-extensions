import { CR_DISPLAY_NOTE, formatLineContent } from "./anchor-format.ts";
import type { SourceSpan } from "./output-layout.ts";
import type { PlannedSlice, SourceRange } from "./slice-page.ts";
import { clampText, utf8Bytes } from "./text.ts";

export const SLICE_ANCHORED_NOTE = ", anchored";

const MAX_LABEL_BYTES = 120;
const MAX_UNBUDGETED_LABEL_BYTES = 160;
/** Bytes kept free for a missing-symbols line that is longer than this. */
const MISSING_RESERVE_BYTES = 48;
/** Shortest preview of a long line worth showing, in bytes. */
const MIN_PREVIEW_BYTES = 8;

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

/** Sizes in UTF-8 bytes. */
interface SliceBudget {
  readonly maxBytes: number;
  /** What a call for this file alone may return, to tell a long line from a small share of a batch. */
  readonly pageBytes: number;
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
  /** Output size in bytes through this row. */
  readonly endBytes: number;
}

function formatRange({ start, end }: SourceRange): string {
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

/** Ranges are ASCII, so their length is their size in bytes. */
function listRanges(ranges: readonly SourceRange[], maxBytes: number): string {
  let text = "";
  for (const [i, range] of ranges.entries()) {
    const piece = i === 0 ? formatRange(range) : `, ${formatRange(range)}`;
    if (i > 0 && text.length + piece.length > maxBytes)
      return `${text}, +${ranges.length - i} more`;
    text += piece;
  }
  return text;
}

/** The missing-symbols line in at most `maxBytes`, naming as many symbols as fit. Empty when nothing fits. */
function fitMissingSymbols(names: readonly string[], maxBytes: number): string {
  const full = `[missing symbols: ${names.join(", ")}]`;
  if (utf8Bytes(full) <= maxBytes) return full;
  const compact = `[missing: ${names.length}]`;
  if (maxBytes < utf8Bytes(`[missing symbols: … (+${names.length} more)]`))
    return compact.length <= maxBytes ? compact : "";

  const prefix = "[missing symbols: ";
  const shown: string[] = [];
  let remaining = Math.max(
    0,
    maxBytes - prefix.length - (utf8Bytes(`… (+${names.length} more)]`) + 2),
  );
  for (const name of names) {
    const piece = shown.length === 0 ? name : `, ${name}`;
    const pieceBytes = utf8Bytes(piece);
    if (pieceBytes > remaining) {
      if (shown.length === 0 && remaining > 4) shown.push(clampText(name, remaining));
      break;
    }
    shown.push(name);
    remaining -= pieceBytes;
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
  maxBytes: number,
): string {
  const rest = slices.map(({ start, end }, i) => ({ start: i === sliceIndex ? line : start, end }));
  const primary = rest.slice(sliceIndex, Math.max(sliceIndex, primaryCount));
  const dependencies = rest.slice(Math.max(sliceIndex, primaryCount));
  const listBytes = Math.floor(maxBytes / 8);
  return [
    ...(primary.length > 0 ? [`remaining: ${listRanges(primary, listBytes)}`] : []),
    ...(dependencies.length > 0
      ? [`remainingDependencies: ${listRanges(dependencies, listBytes)}`]
      : []),
  ].join("; ");
}

/**
 * A prefix of `line`, ending in `…`, whose displayed form fits `maxBytes`. Display shows each CR
 * as `␍`, which takes three bytes where the CR took one.
 */
function clampDisplayed(line: string, maxBytes: number): string {
  let budget = maxBytes;
  let preview = clampText(line, budget);
  for (let over = utf8Bytes(formatLineContent(preview)) - maxBytes; over > 0; ) {
    budget -= over;
    preview = clampText(line, budget);
    over = utf8Bytes(formatLineContent(preview)) - maxBytes;
  }
  return preview;
}

/** Offsets in the output's UTF-16 code units, for slicing the text in JavaScript. */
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
export function renderSlices(source: SliceSource, { maxBytes, pageBytes }: SliceBudget): SliceText {
  const { primary, dependencies, missingSymbols } = source;
  const slices = [...primary, ...dependencies];
  const anchoredNote = source.anchors ? SLICE_ANCHORED_NOTE : "";
  const header = `${source.path} · ${source.totalLines} lines (${slices.length} slice${slices.length === 1 ? "" : "s"}${anchoredNote})`;
  const maxLabelBytes = Number.isFinite(maxBytes)
    ? Math.min(MAX_LABEL_BYTES, Math.max(16, Math.floor(maxBytes * 0.25)))
    : MAX_UNBUDGETED_LABEL_BYTES;
  const sliceHeader = (index: number): string => {
    const { start, end, label } = slices[index];
    const section = index === primary.length ? "=== LOCAL DEPENDENCIES ===\n" : "";
    return `${section}--- L${start}-L${end}${label ? ` (${clampText(label, maxLabelBytes)})` : ""} ---`;
  };

  const chunks: Chunk[] = [{ text: header }];
  const rows: Row[] = [];
  // Charge the header note to the first affected row so dropping that row frees the space.
  let firstCrChunk: number | undefined;
  let used = utf8Bytes(header);
  let overflowed = used > maxBytes;
  for (let i = 0; i < slices.length && !overflowed; i++) {
    const text = sliceHeader(i);
    chunks.push({ text });
    used += utf8Bytes(text) + 1;
    for (let line = slices[i].start; line <= slices[i].end && !overflowed; line++) {
      const lineText = source.formatLine(line);
      if (firstCrChunk === undefined && source.rawLine(line).includes("\r")) {
        firstCrChunk = chunks.length;
        used += utf8Bytes(CR_DISPLAY_NOTE);
      }
      chunks.push({ text: lineText, line });
      used += utf8Bytes(lineText) + 1;
      rows.push({ sliceIndex: i, line, chunkCount: chunks.length, endBytes: used });
      overflowed = used > maxBytes;
    }
  }

  const missing =
    missingSymbols.length > 0 ? `[missing symbols: ${missingSymbols.join(", ")}]` : "";
  const missingBytes = missing ? utf8Bytes(missing) + 1 : 0;
  const finish = (kept: readonly Chunk[], isCut: boolean): SliceText => {
    if (firstCrChunk !== undefined && kept[firstCrChunk]?.line !== undefined) {
      kept = [{ text: header + CR_DISPLAY_NOTE }, ...kept.slice(1)];
    }
    const body = kept.map((chunk) => chunk.text).join("\n");
    const note = missing ? fitMissingSymbols(missingSymbols, maxBytes - utf8Bytes(body) - 1) : "";
    return {
      text: note ? `${body}\n${note}` : body,
      ...layoutOf(kept),
      truncated: isCut || note !== missing,
    };
  };
  if (!overflowed && (used + missingBytes <= maxBytes || rows.length === 0))
    return finish(chunks, false);

  const room = maxBytes - Math.min(missingBytes, MISSING_RESERVE_BYTES);
  if (!overflowed && used <= room) return finish(chunks, false);

  // Drop whole lines until the notice fits. Naming every remaining range comes before keeping one more line.
  const shortNote = ({ line }: Row) => `[... truncated at L${line}]`;
  const fullNote = (row: Row) =>
    `[... truncated at L${row.line} by ${maxBytes}-byte budget; ${describeRemaining(slices, primary.length, row, maxBytes)}; read these as ranges with contextLines:0]`;
  for (const note of [fullNote, shortNote]) {
    for (let next = rows.length - 1; next > 0; next--) {
      const { endBytes, chunkCount } = rows[next - 1];
      if (endBytes > room) continue;
      const text = note(rows[next]);
      if (endBytes + utf8Bytes(text) + 1 <= room)
        return finish([...chunks.slice(0, chunkCount), { text }], true);
    }
  }

  // Not even the first line fits beside the notice.
  if (slices.length === 0)
    return { text: clampText(header, maxBytes), shownRanges: [], spans: [], truncated: true };
  const first = rows[0] ?? { sliceIndex: 0, line: slices[0].start, chunkCount: 0, endBytes: 0 };
  const firstHeader = sliceHeader(first.sliceIndex);
  const line = source.rawLine(first.line);
  const formattedBytes = utf8Bytes(source.formatLine(first.line));
  const base = `${header}\n${firstHeader}`;
  const baseBytes = utf8Bytes(base);
  const available = Math.max(0, room - baseBytes - 1);
  const remaining = describeRemaining(slices, primary.length, first, maxBytes);
  const size = `single line L${first.line} is ${utf8Bytes(line)} bytes`;
  const reason =
    formattedBytes > available
      ? `${size} (${formattedBytes} formatted, exceeds ${available} remaining in ${maxBytes}-byte budget)`
      : `${size} and leaves no space for the continuation`;
  // Only the formatted line itself can exceed a full page. A long path, labels or a
  // small batch share can crowd it out of this display without making the line too long.
  const advice =
    formattedBytes > pageBytes
      ? "use bash/python to inspect the full line"
      : baseBytes + 1 + formattedBytes > pageBytes
        ? "use read for this line"
        : "read just this range in a separate call";
  for (const note of [
    `[... ${reason}; ${advice}; ${remaining}]`,
    `[... truncated at L${first.line}, ${size}]`,
  ]) {
    const noteBytes = utf8Bytes(note);
    if (baseBytes + noteBytes + 1 > room) continue;
    const prefix = `${first.line} [preview] `;
    const previewBytes = room - baseBytes - noteBytes - 2 - prefix.length;
    let preview = previewBytes < utf8Bytes(line) ? clampDisplayed(line, previewBytes) : "";
    if (preview.includes("\r"))
      preview = clampDisplayed(line, previewBytes - utf8Bytes(CR_DISPLAY_NOTE));
    if (utf8Bytes(preview) < MIN_PREVIEW_BYTES) preview = "";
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
  if (note.length > maxBytes)
    return { text: clampText(header, maxBytes), shownRanges: [], spans: [], truncated: true };
  const headerBytes = maxBytes - note.length - 1;
  return finish(
    [...(headerBytes > 0 ? [{ text: clampText(header, headerBytes) }] : []), { text: note }],
    true,
  );
}
