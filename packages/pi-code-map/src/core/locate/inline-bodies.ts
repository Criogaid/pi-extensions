import { FILE_BLOCK_SEPARATOR, type FilePlacement, joinFileBlocks } from "../output-layout.ts";
import { readSliceWithLayout } from "../slice.ts";
import { splitBudget } from "../text.ts";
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
/** Smallest share of the budget at which a file's bodies are still worth showing. */
const MIN_FILE_CHARS = 200;

interface FileBodies {
  readonly absPath: string;
  readonly displayPath: string;
  readonly source: string;
  readonly ranges: Array<{ readonly start: number; readonly end: number; readonly label: string }>;
}

/** Ranges per file text. Two locate passes can hold different texts of one file; each keeps its own block. */
function groupByText(defs: readonly InlineDef[]): FileBodies[] {
  const groups: FileBodies[] = [];
  const seen = new Set<string>();
  for (const { def, source } of defs) {
    const { file, entry } = def;
    const key = `${file.absPath}:${entry.startLine}-${entry.endLine}:${entry.qualifiedName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let group = groups.find((g) => g.absPath === file.absPath && g.source === source);
    if (!group) {
      group = { absPath: file.absPath, displayPath: file.relPath, source, ranges: [] };
      groups.push(group);
    }
    group.ranges.push({ start: entry.startLine, end: entry.endLine, label: entry.qualifiedName });
  }
  return groups;
}

function omittedBodiesNote(count: number): string {
  return `\n[... ${count} definition ${count === 1 ? "body" : "bodies"} omitted]`;
}

export async function renderBodies(
  defs: readonly InlineDef[],
  format: BodyFormat,
  maxChars: number,
): Promise<{
  readonly text: string;
  readonly files: readonly FilePlacement[];
  readonly omitted: number;
  readonly truncated: boolean;
}> {
  const files = groupByText(defs);
  const count = files.reduce((total, file) => total + file.ranges.length, 0);
  if (count === 0) return { text: "", files: [], omitted: 0, truncated: false };
  const available = maxChars - BODY_HEADER.length;

  const slice = ({ absPath, ...bodies }: FileBodies, budget: number) =>
    readSliceWithLayout(absPath, { ...bodies, ...format, maxChars: budget });
  // Measure every file first, so small ones leave their unused share to the larger ones.
  const full: Awaited<ReturnType<typeof slice>>[] = [];
  if (available > 0) for (const file of files) full.push(await slice(file, available));
  const lengths = full.map((block) => (block.truncated ? Infinity : block.text.length));
  const fullLength = lengths.reduce((total, length) => total + length, 0);
  const refit = (i: number, budget: number) =>
    budget === available || lengths[i] <= budget ? full[i] : slice(files[i], budget);

  const separators = (files.length - 1) * FILE_BLOCK_SEPARATOR.length;
  const blocks: typeof full = [];
  if (fullLength <= available - separators) {
    blocks.push(...full);
  } else {
    let remaining = available - omittedBodiesNote(count).length;
    const sharedBudget = remaining - separators;
    if (sharedBudget >= files.length * MIN_FILE_CHARS) {
      for (const [i, share] of splitBudget(lengths, sharedBudget).entries()) blocks.push(await refit(i, share));
    } else {
      for (let i = 0; i < files.length && remaining >= MIN_FILE_CHARS; i++) {
        const block = await refit(i, Math.max(MIN_FILE_CHARS, Math.floor(remaining / (files.length - i))));
        blocks.push(block);
        remaining -= block.text.length + FILE_BLOCK_SEPARATOR.length;
      }
    }
  }
  const omitted = files.reduce((total, { ranges }, i) => total + ranges.filter((range) =>
    !blocks[i]?.shownRanges.some((shown) => shown.start <= range.end && range.start <= shown.end),
  ).length, 0);
  const bodies = joinFileBlocks(blocks, BODY_HEADER);
  const note = omitted > 0 ? omittedBodiesNote(omitted) : "";
  const room = maxChars - bodies.text.length;
  const compact = "\n[bodies…]";
  const suffix = note.length <= room ? note : compact.length <= room ? compact : room > 0 ? "…" : "";
  return {
    text: `${bodies.text}${suffix}`,
    files: bodies.files,
    omitted,
    truncated: omitted > 0 || blocks.some((block) => block.truncated),
  };
}
