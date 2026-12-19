/**
 * grep's result: payload rows (anchored or plain previews, file headers and their TUI parser),
 * the payload budget, and every report fact grep states, including search failures.
 *
 * @module pi-hashline-edit/pi
 */
import { DiagnosticBuffer } from "./diagnostic-buffer.ts";
import {
  CONTEXT_SEPARATOR,
  displayCarriageReturns,
  plainRow,
  ROW_SEPARATOR,
  type AnchorFormatter,
} from "./anchor-format.ts";
import type { GrepFileMatch, searchFiles } from "./grep-search.ts";
import type { SearchWarning } from "./error-text.ts";
import { rereadMatches, type LineCollector } from "./grep-reread.ts";
import { formatByteSize, MAX_UNNARROWED_SCAN_BYTES, type OutputBudgets } from "./budgets.ts";
import { HashlineError } from "../core/errors.ts";
import { serializePath } from "./path.ts";
import type { GrepScriptOutput, OutcomeVariant, Report, SuccessFacts } from "./report-schema.ts";

/** UTF-16 units kept before the match column when a preview window is cut. */
const GREP_PREVIEW_LEAD = 100;

/** File header: `<path> · <N> match(es)`. parseFileHeader is its TUI parser. */
function formatFileHeader(path: string, matches: number): string {
  return `${path} · ${matches} match${matches !== 1 ? "es" : ""}`;
}
const FILE_HEADER = /^(.+?) · (\d+ match(?:es)?)$/s;

/**
 * The row between two groups of rows that are not adjacent lines of one file, as ripgrep prints
 * it. Only a search with context rows has groups; render/grep.ts reads this row back for the TUI.
 */
export const CONTEXT_GAP = "--";

export function parseFileHeader(line: string): { path: string; summary: string } | undefined {
  const match = FILE_HEADER.exec(line);
  return match ? { path: match[1], summary: match[2] } : undefined;
}

/** Distinct search diagnostics within their budget, keeping opening context and the final cause. */
function searchDiagnostics(
  warnings: readonly SearchWarning[],
  cwd: string,
  budget: OutputBudgets,
): string {
  const diagnostics = new DiagnosticBuffer(budget.fieldBytes);
  const seen = new Set<string>();
  for (const warning of warnings) {
    const key = `${warning.path ?? ""}\u0000${warning.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const path = warning.path ? `${serializePath(cwd, warning.path)}: ` : "";
    diagnostics.append(`${path}${warning.reason}\n`);
  }
  return diagnostics.toString().trimEnd();
}

/** How the search was bounded and which named paths it skipped; stated with success and failure alike. */
type SearchFacts = Pick<Report, "scanLimit" | "missing">;

/** No result can be returned from an incomplete search: report it rather than "no matches". */
function searchIncompleteError(
  message: string,
  warnings: readonly SearchWarning[],
  cwd: string,
  budget: OutputBudgets,
  searchFacts: SearchFacts,
): HashlineError<"SEARCH_INCOMPLETE"> {
  return new HashlineError("SEARCH_INCOMPLETE", message, {
    facts: { ...searchFacts, diagnostics: searchDiagnostics(warnings, cwd, budget) },
  });
}

/** Raw preview (including ellipses) and its optional display-only column label. */
interface Preview {
  readonly text: string;
  readonly label?: string;
  readonly kept?: number;
}

/** Slices start and end on this so an astral character is never split. */
const LOW_SURROGATE = /[\uDC00-\uDFFF]/;

function previewLine(text: string, column = 0, maxUnits: number): Preview {
  if (text.length <= maxUnits) return { text };
  const lead = Math.min(GREP_PREVIEW_LEAD, Math.floor(maxUnits / 5));
  let start = Math.max(0, Math.min(column - lead, text.length - maxUnits));
  if (start > 0 && LOW_SURROGATE.test(text[start])) start--;
  let end = Math.min(text.length, start + maxUnits);
  if (end < text.length && LOW_SURROGATE.test(text[end])) end--;
  if (end === start) return { text: "…", kept: 0 };
  return {
    text: `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
    label: `[partial, columns ${start + 1}-${end}] `,
    kept: end - start,
  };
}

/**
 * The widest preview narrower than `maxUnits` that `fits`: a column range, or, when the range
 * label crowds out the match, the matched character alone.
 */
function narrowPreview(
  text: string,
  column: number | undefined,
  maxUnits: number,
  fits: (preview: Preview) => boolean,
): Preview {
  let preview: Preview = { text: "…", kept: 0 };
  let low = 1;
  let high = Math.min(maxUnits, text.length) - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = previewLine(text, column, middle);
    if (fits(candidate)) {
      preview = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (preview.kept !== 0 || !text.length) return preview;
  let start = Math.min(column ?? 0, text.length - 1);
  if (LOW_SURROGATE.test(text[start])) start--;
  // biome-ignore lint/style/noNonNullAssertion: start is clamped inside the non-empty text above.
  const character = String.fromCodePoint(text.codePointAt(start)!);
  const compact = {
    text: `${start ? "…" : ""}${character}${start + character.length < text.length ? "…" : ""}`,
    kept: character.length,
  };
  return fits(compact) ? compact : preview;
}

interface MatchDisplayOptions {
  readonly cwd: string;
  readonly context: number;
  readonly anchors: AnchorFormatter | undefined;
  readonly budget: OutputBudgets;
}

type ScriptFile = GrepScriptOutput["files"][number];

interface SourceRow {
  readonly line: ScriptFile["lines"][number];
  readonly match: boolean;
  readonly kept?: number;
}

/** The header occupies display index 0. Each subsequent entry includes any preceding gap. */
interface ContentBlock {
  readonly path: string;
  readonly lines: readonly string[];
  readonly rows: readonly SourceRow[];
  readonly matches: number;
  readonly validUtf8: boolean;
  /** The hits-only prefix, shared with `lines` when context is zero. */
  readonly withoutContext: readonly string[];
}

function rowBytes(row: string, separator: string): number {
  return Buffer.byteLength(row) + separator.length;
}

/** Keep the first overflowing row so the ordered fill still sees where this block ends. */
function filePrefix(header: string, maxBytes: number) {
  const lines = [header];
  let remaining = maxBytes - rowBytes(header, "");
  return {
    lines,
    get open() {
      return remaining >= 0;
    },
    append(row: string) {
      remaining -= rowBytes(row, "\n");
      lines.push(row);
    },
  };
}

/**
 * Each prefix fits at most the full call budget. Earlier blocks can only reduce that space.
 * Narrow each prefix's first row to the space remaining after its header.
 */
function contentBlock(
  { filePath, rows, snapshot }: GrepFileMatch,
  { cwd, anchors, budget, context }: MatchDisplayOptions,
): LineCollector<ContentBlock> {
  const columns = new Map(rows.map((match) => [match.lineNumber, match.column]));
  const displayPath = serializePath(cwd, filePath);
  const header = formatFileHeader(displayPath, rows.length);
  const content = filePrefix(header, budget.grepBytes);
  const solo = context > 0 ? filePrefix(header, budget.grepBytes) : undefined;
  const firstRowBytes = budget.grepBytes - rowBytes(header, "\n");
  const sourceRows: SourceRow[] = [];
  let previousLine = 0;
  return {
    select: (number) => content.open || (solo?.open === true && columns.has(number)),
    onLine(number, text) {
      // Rows make CR visible one unit for one, so preview columns stay source columns.
      const column = columns.get(number);
      const gap = context > 0 && previousLine !== 0 && number > previousLine + 1;
      previousLine = number;
      const match = column !== undefined;
      const separator = match ? ROW_SEPARATOR : CONTEXT_SEPARATOR;
      const regular = previewLine(text, column, budget.grepPreviewUnits);
      const reference =
        snapshot.validUtf8 && anchors && regular.kept === undefined
          ? anchors.anchor(number, text)
          : number;
      const render = (ref: string | number, preview: Preview) => {
        const display = (preview.label ?? "") + preview.text;
        return typeof ref === "number"
          ? plainRow(ref, display, separator)
          : `${ref}${separator}${displayCarriageReturns(display)}`;
      };
      const row = render(reference, regular);
      const firstContent = content.lines.length === 1;
      const firstSolo = match && solo?.lines.length === 1;
      let first = regular;
      if ((firstContent || firstSolo) && Buffer.byteLength(row) > firstRowBytes) {
        // A shortened row always uses a numeric reference, including during the fit check.
        first = narrowPreview(
          text,
          column,
          budget.grepPreviewUnits,
          (candidate) => Buffer.byteLength(render(number, candidate)) <= firstRowBytes,
        );
      }
      const firstRow = first === regular ? row : render(number, first);
      if (solo?.open && match) solo.append(firstSolo ? firstRow : row);
      if (!content.open) return;
      const preview = firstContent ? first : regular;
      // A substring can retain a whole input chunk or a multi-MiB line. Copy only the
      // bounded, decoded source before keeping it beyond this callback.
      const raw = Buffer.from(preview.text).toString();
      sourceRows.push({
        line: [preview.kept === undefined ? reference : number, raw],
        match,
        kept: preview.kept,
      });
      const gapPrefix = gap ? `${CONTEXT_GAP}\n` : "";
      content.append(gapPrefix + (firstContent ? firstRow : row));
    },
    finish: () => ({
      path: displayPath,
      lines: content.lines,
      rows: sourceRows,
      matches: rows.length,
      validUtf8: snapshot.validUtf8,
      withoutContext: solo?.lines ?? content.lines,
    }),
  };
}

/** Fit whole rows, including any blank separator that belongs to a file header. */
function fitPayload(blocks: Iterable<Iterable<string>>, maxBytes: number) {
  const kept: string[] = [];
  const shown: number[] = [];
  let bytes = 0;
  for (const lines of blocks) {
    let prefix = kept.length ? "\n\n" : "";
    const start = kept.length;
    for (const line of lines) {
      bytes += rowBytes(line, prefix);
      if (bytes > maxBytes) {
        shown.push(kept.length - start);
        return { kept, shown, truncated: true };
      }
      kept.push(prefix + line);
      prefix = "\n";
    }
    shown.push(kept.length - start);
  }
  return { kept, shown, truncated: false };
}

/**
 * grep's payload and facts for a finished search. The payload is absent when nothing matched;
 * a search that cannot confirm any result fails with SEARCH_INCOMPLETE instead.
 */
export async function grepOutput(
  options: MatchDisplayOptions & {
    readonly signal: AbortSignal;
    readonly search: Omit<Awaited<ReturnType<typeof searchFiles>>, "warnings">;
    /** Scope and search warnings, in the order those stages produced them. */
    readonly warnings: readonly SearchWarning[];
    /** Resolved paths that do not exist; the other paths were searched. */
    readonly missing: readonly string[];
    readonly effectiveLimit: number;
    /** A literal pattern contains `|`, which matches only that character. */
    readonly literalPipe: boolean;
  },
): Promise<{
  payload?: string;
  files: GrepScriptOutput["files"];
  facts: SuccessFacts<"grep">;
  payloadShowsCounts?: true;
  next?: OutcomeVariant;
}> {
  const { cwd, search, warnings, missing, context, effectiveLimit, literalPipe, budget, signal } =
    options;
  const searchFacts: SearchFacts = {
    scanLimit: search.scanLimitReached ? formatByteSize(MAX_UNNARROWED_SCAN_BYTES) : undefined,
    missing: missing.length ? [...missing] : undefined,
  };
  if (search.files.length === 0) {
    if (warnings.length)
      throw searchIncompleteError("No matches confirmed.", warnings, cwd, budget, searchFacts);
    return {
      files: [],
      // A literal `|` finding nothing most likely meant alternatives.
      facts: {
        matches: 0,
        files: 0,
        ...searchFacts,
        literalPipe: literalPipe || undefined,
      },
    };
  }
  const blocks: ContentBlock[] = [];
  const diagnostics = [...warnings];
  const results = await rereadMatches(search.files, context, signal, (file) =>
    contentBlock(file, options),
  );
  for (const result of results) {
    if ("warning" in result) diagnostics.push(result.warning);
    else blocks.push(result.value);
  }
  if (!blocks.length && diagnostics.length)
    throw searchIncompleteError(
      "No matches could be displayed.",
      diagnostics,
      cwd,
      budget,
      searchFacts,
    );

  const { kept, shown, truncated } = fitPayload(
    blocks.map(({ lines }) => lines),
    budget.grepBytes,
  );
  const invalidUtf8: string[] = [];
  const files: ScriptFile[] = [];
  let previewLimit = Infinity;
  let shownHits = 0;
  let next: OutcomeVariant | undefined;
  for (const [index, count] of shown.entries()) {
    // A file shown only by its header has no preview rows.
    if (count <= 1) continue;
    const block = blocks[index];
    if (!block.validUtf8) invalidUtf8.push(block.path);
    const file: ScriptFile = { path: block.path, lines: [] };
    const matchIndices: number[] = [];
    // Count only delivered source rows. Headers and gap markers have no script index.
    for (let i = 0; i < count - 1; i++) {
      const { line, match, kept: previewUnits } = block.rows[i];
      file.lines.push(line);
      if (match) matchIndices.push(i);
      if (previewUnits !== undefined) {
        file.previewIndices ??= [];
        file.previewIndices.push(i);
        previewLimit = Math.min(previewLimit, previewUnits);
      }
    }
    shownHits += matchIndices.length;
    if (matchIndices.length !== file.lines.length) file.matchIndices = matchIndices;
    files.push(file);
  }
  if (truncated && context > 0) {
    const withoutContext = fitPayload(
      blocks.map((block) => block.withoutContext),
      budget.grepBytes,
    ).shown;
    const hitCount = withoutContext.reduce((sum, count) => sum + Math.max(0, count - 1), 0);
    if (hitCount > shownHits) next = "contextRows";
  }
  return {
    payload: kept.join(""),
    files,
    facts: {
      matches: blocks.reduce((sum, block) => sum + block.matches, 0),
      files: blocks.length,
      ...searchFacts,
      matchLimit: search.matchLimitReached ? effectiveLimit : undefined,
      outputLimit: truncated ? formatByteSize(budget.grepBytes) : undefined,
      linePreviewLimit: previewLimit === Infinity ? undefined : previewLimit,
      invalidUtf8: invalidUtf8.length ? invalidUtf8 : undefined,
      diagnostics: diagnostics.length ? searchDiagnostics(diagnostics, cwd, budget) : undefined,
    },
    // A single complete file block states its path and match count.
    payloadShowsCounts: (!truncated && blocks.length === 1) || undefined,
    next,
  };
}
