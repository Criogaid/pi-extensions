import { CR_DISPLAY_NOTE, formatLineContent } from "../anchor-format.ts";
import type { OutlineEntry } from "../outline/types.ts";
import { clampAround, clampText, sliceHeadBytes, utf8Bytes } from "../text.ts";
import type { QueryDefs } from "./definitions.ts";
import { MAX_REF_SNIPPET_CHARS, type RankedRefs, type RefHit } from "./refs.ts";
import { MAX_SCAN_FILE_BYTES } from "./scan.ts";

export const SCAN_FILE_LIMIT = `${MAX_SCAN_FILE_BYTES / 1024 ** 2} MiB`;
const SIZE_NOTE = `Files over ${SCAN_FILE_LIMIT} are not searched.`;
const INDEX_CUT_NOTE = "\n[... index truncated; narrow path/glob or queries]";
const EMPTY_DEFS = "DEFS (0)";
const EMPTY_REFS = "REFS (0)";

/** Whole rows of `index` within `maxBytes` UTF-8 bytes, closed by a truncation notice when cut. */
function fitIndex(index: string, maxBytes: number): string {
  if (utf8Bytes(index) <= maxBytes) return index;
  const head = sliceHeadBytes(index, Math.max(0, maxBytes - INDEX_CUT_NOTE.length));
  const cut = index[head.length] === "\n" ? head.length : head.lastIndexOf("\n");
  if (cut > index.indexOf("\n")) return `${index.slice(0, cut)}${INDEX_CUT_NOTE}`;
  // Even when the full truncation notice won't fit, keep the first CR warning and its row together.
  const fits = sliceHeadBytes(index, maxBytes).length;
  const end = index.indexOf("\n", fits);
  if (index.endsWith(CR_DISPLAY_NOTE, end < 0 ? index.length : end)) {
    const start = index.lastIndexOf("\n", fits - 1) + 1;
    // The rows before the CR row, then an ellipsis where that row starts.
    return clampText(index, Math.min(maxBytes, utf8Bytes(index.slice(0, start)) + 3));
  }
  return clampText(index, maxBytes);
}

export function renderIndex(
  lines: readonly string[],
  maxBytes: number,
  sizeNoteAfter = lines.findIndex((line) => line === EMPTY_DEFS || line === EMPTY_REFS),
) {
  if (sizeNoteAfter < 0) {
    const index = lines.join("\n");
    return { text: fitIndex(index, maxBytes), truncated: utf8Bytes(index) > maxBytes };
  }

  const before = lines.slice(0, sizeNoteAfter + 1).join("\n");
  const throughNote = `${before}\n${SIZE_NOTE}`;
  const index = [throughNote, ...lines.slice(sizeNoteAfter + 1)].join("\n");
  const text = fitIndex(index, maxBytes);
  if (text.startsWith(throughNote)) return { text, truncated: utf8Bytes(index) > maxBytes };

  // Reserve space for the size note when its usual position falls past the cut.
  const remaining = maxBytes - utf8Bytes(SIZE_NOTE) - 1;
  return {
    text: `${fitIndex(lines.join("\n"), remaining)}\n${SIZE_NOTE}`,
    truncated: true,
  };
}

export function renderDefs({ matched, shown }: QueryDefs): string[] {
  if (shown.length === 0) return [EMPTY_DEFS];
  const omitted = matched.length - shown.length;
  return [
    `DEFS (${shown.length}${omitted > 0 ? ` (+${omitted} related/substring)` : ""}):`,
    ...shown.map(({ file, entry }) => {
      const span =
        entry.startLine === entry.endLine
          ? `L${entry.startLine}`
          : `L${entry.startLine}-${entry.endLine}`;
      return `  ${file.relPath} [${span}] ${entry.signature}`;
    }),
  ];
}

/** References on the lines of one enclosing symbol, or of a file's top level. */
export interface RefGroup {
  readonly path: string;
  readonly enclosing: OutlineEntry | null;
  /** Another group has the same path, qualified name and lines, so only the signature tells them apart. */
  readonly isOverloaded: boolean;
  readonly lines: readonly (readonly [line: number, snippet: string])[];
}

/** The references of one query within its `maxRefs` limit. */
export interface SelectedRefs {
  readonly groups: readonly RefGroup[];
  readonly totalCount: number;
  readonly fileCount: number;
  /** References in `groups` and beyond `maxRefs`, without looser matches. */
  readonly omittedCount: number;
  readonly omittedGroupCount: number;
  readonly looserCount: number;
  readonly looserNote: string;
}

/** The trimmed hit line, or the part of it around the match. */
function snippetOf({ line: { text }, span: [from, to] }: RefHit): string {
  const trimmed = text.trim();
  const indent = text.length - text.trimStart().length;
  const toColumn = (col: number) => Math.min(Math.max(0, col - indent), trimmed.length);
  return clampAround(trimmed, toColumn(from), toColumn(to), MAX_REF_SNIPPET_CHARS);
}

/** References grouped by the symbol that contains them, production files before tests. */
function groupRefs(hits: readonly RefHit[]): RefGroup[] {
  interface HitGroup {
    readonly first: RefHit;
    /** File, qualified name and line span of the enclosing symbol. Overloads written on one line share it. */
    readonly label: string;
    readonly firstLine: number;
    readonly firstCol: number;
    readonly hits: RefHit[];
  }
  const groups = new Map<string, HitGroup>();
  const groupsPerLabel = new Map<string, number>();
  for (const hit of hits) {
    const { file, enclosing, line } = hit;
    const symbol = enclosing
      ? `${enclosing.qualifiedName} [${enclosing.startLine}-${enclosing.endLine}]`
      : "";
    const label = `${file.relPath} :: ${symbol}`;
    const firstCol = enclosing?.startCol ?? 0;
    const key = `${label}:${firstCol}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        first: hit,
        label,
        firstLine: enclosing?.startLine ?? line.line,
        firstCol,
        hits: [],
      };
      groups.set(key, group);
      groupsPerLabel.set(label, (groupsPerLabel.get(label) ?? 0) + 1);
    }
    group.hits.push(hit);
  }
  const sorted = [...groups.values()].sort((a, b) => {
    const fileA = a.first.file;
    const fileB = b.first.file;
    if (fileA.isTest !== fileB.isTest) return fileA.isTest ? 1 : -1;
    const byPath = fileA.relPath.localeCompare(fileB.relPath);
    if (byPath !== 0) return byPath;
    return a.firstLine !== b.firstLine ? a.firstLine - b.firstLine : a.firstCol - b.firstCol;
  });
  return sorted.map(({ first, label, hits: groupHits }) => ({
    path: first.file.relPath,
    enclosing: first.enclosing,
    isOverloaded: first.enclosing !== null && (groupsPerLabel.get(label) ?? 0) > 1,
    lines: groupHits.map((hit) => [hit.line.line, snippetOf(hit)] as const),
  }));
}

export function selectRefs(
  { hits, looserCount, looserNote }: RankedRefs,
  maxRefs: number,
): SelectedRefs {
  const all = groupRefs(hits);
  const groups: RefGroup[] = [];
  let shownCount = 0;
  for (const group of all) {
    if (shownCount >= maxRefs) break;
    const lines = group.lines.slice(0, maxRefs - shownCount);
    groups.push({ ...group, lines });
    shownCount += lines.length;
  }
  return {
    groups,
    totalCount: hits.length,
    fileCount: new Set(hits.map((h) => h.file.relPath)).size,
    omittedCount: hits.length - shownCount,
    omittedGroupCount: all.length - groups.length,
    looserCount,
    looserNote,
  };
}

export function renderRefs(refs: SelectedRefs): string[] {
  const { groups, totalCount, fileCount, omittedCount, omittedGroupCount, looserNote } = refs;
  if (totalCount === 0) return [EMPTY_REFS];
  const out = [
    `REFS (${totalCount} in ${fileCount} file${fileCount === 1 ? "" : "s"}${looserNote}):`,
  ];
  let warned = false;
  for (const { path, enclosing, isOverloaded, lines } of groups) {
    const symbol = enclosing
      ? `${isOverloaded ? enclosing.signature : enclosing.qualifiedName} [L${enclosing.startLine}-${enclosing.endLine}]`
      : "(top-level)";
    out.push(`  ${path} :: ${symbol}`);
    for (const [line, snippet] of lines) {
      // Keep the warning with the affected row when the index is truncated.
      const note = !warned && snippet.includes("\r") ? CR_DISPLAY_NOTE : "";
      if (note) warned = true;
      out.push(`    L${line}: ${formatLineContent(snippet)}${note}`);
    }
  }
  if (omittedCount > 0) {
    const blocks = omittedGroupCount > 0 ? ` across ${omittedGroupCount} more blocks` : "";
    out.push(`  [+${omittedCount} more refs${blocks}; narrow path/glob or raise maxRefsPerQuery]`);
  }
  return out;
}
