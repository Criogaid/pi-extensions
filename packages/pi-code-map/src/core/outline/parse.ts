import { Parser } from "web-tree-sitter";
import { blankCpp20ModuleExportFromTree, normalizeCppSpacedOperators } from "./cpp-source.ts";
import { normalizeKinds } from "./kinds.ts";
import { getLanguage, type LangSpec } from "./languages.ts";
import { normalizeRust2024Extern } from "./rust-source.ts";
import { blankAnonymousDefaultAbstractFromTree } from "./ts-source.ts";
import type { OutlineEntry } from "./types.ts";
import type { RestoredKeyword } from "./walk-context.ts";
import { collectEntries } from "./walk.ts";

type Tree = NonNullable<ReturnType<Parser["parse"]>>;

interface NormalizedSource {
  readonly text: string;
  readonly restoredKeywords: ReadonlyMap<number, RestoredKeyword>;
}

const NO_KEYWORDS: ReadonlyMap<number, RestoredKeyword> = new Map();

/** Rewrite syntax the grammar rejects before the first parse. */
function normalizeSource(spec: LangSpec, source: string): NormalizedSource {
  if (spec.id === "cpp")
    return { text: normalizeCppSpacedOperators(source), restoredKeywords: NO_KEYWORDS };
  const rust = spec.id === "rust" ? normalizeRust2024Extern(source) : null;
  return rust !== null
    ? { text: rust.text, restoredKeywords: rust.restoredSafeStarts }
    : { text: source, restoredKeywords: NO_KEYWORDS };
}

/** Rewrite syntax that only the first parse can locate; null when that parse stands. */
function renormalizeFromTree(spec: LangSpec, tree: Tree, text: string): NormalizedSource | null {
  if (spec.id === "typescript" || spec.id === "tsx") {
    const blanked = blankAnonymousDefaultAbstractFromTree(tree, text);
    return blanked === null ? null : { text: blanked, restoredKeywords: NO_KEYWORDS };
  }
  if (spec.id !== "cpp") return null;
  const blanked = blankCpp20ModuleExportFromTree(tree, text);
  return blanked === null
    ? null
    : { text: blanked.text, restoredKeywords: blanked.restoredExportStarts };
}

/** Parse `source` with Tree-sitter and collect its declarations down to `maxDepth`. */
export async function parseEntries(
  spec: LangSpec,
  source: string,
  maxDepth: number,
): Promise<OutlineEntry[]> {
  const language = await getLanguage(spec);
  const parser = new Parser();
  let tree: Tree | null = null;
  try {
    parser.setLanguage(language);
    let parsed = normalizeSource(spec, source);
    tree = parser.parse(parsed.text);
    if (!tree) throw new Error(`Tree-sitter failed to parse ${spec.id}.`);
    const renormalized = renormalizeFromTree(spec, tree, parsed.text);
    if (renormalized) {
      parsed = renormalized;
      tree.delete();
      tree = parser.parse(parsed.text);
      if (!tree) throw new Error(`Tree-sitter failed to parse ${spec.id}.`);
    }
    const entries = collectEntries(tree.rootNode, {
      spec,
      maxDepth,
      originalSource:
        parsed.text !== source && parsed.text.length === source.length ? source : null,
      restoredKeywords: parsed.restoredKeywords,
    });
    return normalizeKinds(entries, spec);
  } finally {
    tree?.delete();
    parser.delete();
  }
}
