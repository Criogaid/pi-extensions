import { clampText } from "../text.ts";
import type { QueryDefs } from "./definitions.ts";
import type { RankedRefs, RefHit } from "./refs.ts";
import { MAX_SCAN_FILE_BYTES } from "./scan.ts";

const MAX_REF_SNIPPET_CHARS = 140;
export const SCAN_FILE_LIMIT = `${MAX_SCAN_FILE_BYTES / 1024 ** 2} MiB`;
const SIZE_NOTE = `Files over ${SCAN_FILE_LIMIT} are not searched.`;
const INDEX_CUT_NOTE = "\n[... index truncated; narrow path/glob or queries]";
const EMPTY_DEFS = "DEFS (0)";
const EMPTY_REFS = "REFS (0)";

function fitIndex(index: string, maxChars: number): string {
  if (index.length <= maxChars) return index;
  const cut = index.lastIndexOf("\n", maxChars - INDEX_CUT_NOTE.length);
  return cut > index.indexOf("\n") ? `${index.slice(0, cut)}${INDEX_CUT_NOTE}` : clampText(index, maxChars);
}

export function renderIndex(
  lines: readonly string[],
  maxChars: number,
  sizeNoteAfter = lines.findIndex((line) => line === EMPTY_DEFS || line === EMPTY_REFS),
) {
  if (sizeNoteAfter < 0) {
    const index = lines.join("\n");
    return { text: fitIndex(index, maxChars), truncated: index.length > maxChars };
  }

  const before = lines.slice(0, sizeNoteAfter + 1).join("\n");
  const throughNote = `${before}\n${SIZE_NOTE}`;
  const index = [throughNote, ...lines.slice(sizeNoteAfter + 1)].join("\n");
  const text = fitIndex(index, maxChars);
  if (text.startsWith(throughNote)) return { text, truncated: index.length > maxChars };

  // Reserve space for the size note when its usual position falls past the cut.
  const remaining = maxChars - SIZE_NOTE.length - 1;
  return {
    text: `${fitIndex(lines.join("\n"), remaining)}\n${SIZE_NOTE}`,
    truncated: true,
  };
}

function trimSnippet(lineText: string): string {
  return clampText(lineText.trim(), MAX_REF_SNIPPET_CHARS);
}

export function renderDefs({ matched, shown }: QueryDefs): string[] {
  if (shown.length === 0) return [EMPTY_DEFS];
  const omitted = matched.length - shown.length;
  return [
    `DEFS (${shown.length}${omitted > 0 ? ` (+${omitted} related/substring)` : ""}):`,
    ...shown.map(({ file, entry }) => {
      const span = entry.startLine === entry.endLine ? `L${entry.startLine}` : `L${entry.startLine}-${entry.endLine}`;
      return `  ${file.relPath} [${span}] ${entry.signature}`;
    }),
  ];
}

interface RefGroup {
  readonly first: RefHit;
  /** File, qualified name and line span of the enclosing symbol. Overloads written on one line share it. */
  readonly label: string;
  readonly firstLine: number;
  readonly firstCol: number;
  readonly lines: string[];
}

/** References grouped by the symbol that contains them, production files before tests. */
function groupRefs(hits: readonly RefHit[]): RefGroup[] {
  const groups = new Map<string, RefGroup>();
  for (const hit of hits) {
    const { file, enclosing, line } = hit;
    const symbol = enclosing
      ? `${enclosing.qualifiedName} [L${enclosing.startLine}-${enclosing.endLine}]`
      : "(top-level)";
    const label = `${file.relPath} :: ${symbol}`;
    const firstCol = enclosing?.startCol ?? 0;
    const key = `${label}:${firstCol}`;
    let group = groups.get(key);
    if (!group) {
      group = { first: hit, label, firstLine: enclosing?.startLine ?? line.line, firstCol, lines: [] };
      groups.set(key, group);
    }
    group.lines.push(`    L${line.line}: ${trimSnippet(line.text)}`);
  }
  return [...groups.values()].sort((a, b) => {
    const fileA = a.first.file;
    const fileB = b.first.file;
    if (fileA.isTest !== fileB.isTest) return fileA.isTest ? 1 : -1;
    const byPath = fileA.relPath.localeCompare(fileB.relPath);
    if (byPath !== 0) return byPath;
    return a.firstLine !== b.firstLine ? a.firstLine - b.firstLine : a.firstCol - b.firstCol;
  });
}

export function renderRefs({ hits, looserNote }: RankedRefs, maxRefs: number): string[] {
  if (hits.length === 0) return [EMPTY_REFS];
  const groups = groupRefs(hits);
  const groupsPerLabel = new Map<string, number>();
  for (const { label } of groups) groupsPerLabel.set(label, (groupsPerLabel.get(label) ?? 0) + 1);

  const fileCount = new Set(hits.map((h) => h.file.relPath)).size;
  const out = [`REFS (${hits.length} in ${fileCount} file${fileCount === 1 ? "" : "s"}${looserNote}):`];
  let shownLines = 0;
  let omittedGroups = 0;
  for (const { first, label, lines } of groups) {
    if (shownLines >= maxRefs) {
      omittedGroups++;
      continue;
    }
    const { file, enclosing } = first;
    const isOverloaded = (groupsPerLabel.get(label) ?? 0) > 1;
    const header =
      enclosing && isOverloaded
        ? `${file.relPath} :: ${enclosing.signature} [L${enclosing.startLine}-${enclosing.endLine}]`
        : label;
    const shown = lines.slice(0, maxRefs - shownLines);
    out.push(`  ${header}`, ...shown);
    shownLines += shown.length;
  }
  if (hits.length > shownLines) {
    const blocks = omittedGroups > 0 ? ` across ${omittedGroups} more blocks` : "";
    out.push(`  [+${hits.length - shownLines} more refs${blocks}; narrow path/glob or raise maxRefsPerQuery]`);
  }
  return out;
}
