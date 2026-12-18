import { normalizeOperatorSpelling } from "../outline/names.ts";
import type { OutlineEntry } from "../outline/types.ts";
import type { CandidateFile } from "./candidates.ts";
import { foldCase } from "./case-fold.ts";
import { buildOperatorFlexPattern, escapeRegex } from "./query.ts";

/**
 * Lightweight language-agnostic definition-shape matcher used to rank candidate files BEFORE
 * applying the 80-file AST parse cap so definition files in large repos are parsed first.
 */
export function buildDefShapeRegExp(term: string, caseInsensitive: boolean): RegExp {
  const opFlex = buildOperatorFlexPattern(term);
  const esc = opFlex ?? escapeRegex(term);
  const flags = caseInsensitive ? "iu" : "u";
  const modifiers =
    "(?:export\\s+|default\\s+|public\\s+|private\\s+|protected\\s+|internal\\s+|friend\\s+|pub(?:\\([^)]*\\))?\\s+|async\\s+|static\\s+|abstract\\s+|declare\\s+|override\\s+|virtual\\s+|inline\\s+|extern\\s+|final\\s+|sealed\\s+|unsafe\\s+|synchronized\\s+|readonly\\s+|constexpr\\s+|const\\s+)*";
  const keywords =
    "(?:func(?:\\s*\\([^)]*\\))?|function\\*?|class|interface|type|struct|enum|trait|impl(?:\\s*<[^>]*>)?(?:\\s+\\S+\\s+for)?|def|fn|mod|namespace|record|const|let|var|typedef(?:\\s+(?:struct|enum|union))?)";
  const typedReturn = "(?:[A-Za-z_][\\w:<>,[\\]*&?.\\s]{0,60}?\\s+)";
  return new RegExp(
    `(?:^|[\\s;{(])${modifiers}${keywords}\\s+${esc}(?![\\p{ID_Continue}$])|(?:^|[\\s;{(])${modifiers}(?:${typedReturn})?${esc}\\s*(?:<[^>{}]*>\\s*)?\\([^)]*\\)\\s*(?:const\\s*)?(?::[^{;]+)?(?:\\{|=>|;)|^\\s*${modifiers}${esc}\\s*[:=]\\s*(?:async\\s+)?(?:\\(|function\\b|class\\b)|^\\s*#define\\s+${esc}(?![\\p{ID_Continue}$])`,
    flags,
  );
}

export function scoreDefinition(
  entry: OutlineEntry,
  query: string,
  isMarkdown: boolean,
): number | null {
  if (entry.name === query || entry.qualifiedName === query) return 0;
  const normQuery = isMarkdown ? query : normalizeOperatorSpelling(query);
  const queryFold = foldCase(query);
  const normQueryFold = foldCase(normQuery);
  const normName = isMarkdown ? entry.name : normalizeOperatorSpelling(entry.name);
  const normQualified = isMarkdown
    ? entry.qualifiedName
    : normalizeOperatorSpelling(entry.qualifiedName);
  const nameFold = foldCase(entry.name);
  const qualifiedFold = foldCase(entry.qualifiedName);
  const normNameFold = foldCase(normName);
  const normQualifiedFold = foldCase(normQualified);
  if (!isMarkdown && (normName === normQuery || normQualified === normQuery)) {
    return 0;
  }
  if (
    (!isMarkdown &&
      (entry.qualifiedName.endsWith(`.${query}`) ||
        entry.qualifiedName.endsWith(`::${query}`) ||
        normQualified.endsWith(`.${normQuery}`) ||
        normQualified.endsWith(`::${normQuery}`))) ||
    nameFold === queryFold ||
    qualifiedFold === queryFold ||
    (!isMarkdown && (normNameFold === normQueryFold || normQualifiedFold === normQueryFold))
  ) {
    return 1;
  }
  if (nameFold.startsWith(queryFold) || (!isMarkdown && normNameFold.startsWith(normQueryFold))) {
    return 2;
  }
  if (
    nameFold.includes(queryFold) ||
    qualifiedFold.includes(queryFold) ||
    (!isMarkdown &&
      (normNameFold.includes(normQueryFold) || normQualifiedFold.includes(normQueryFold)))
  ) {
    return 3;
  }
  return null;
}

export interface LocatedDef {
  readonly file: CandidateFile;
  readonly entry: OutlineEntry;
  readonly score: number;
}

/** Definitions of one query, best match first. */
export interface QueryDefs {
  readonly matched: readonly LocatedDef[];
  readonly shown: readonly LocatedDef[];
}

/** Qualified names of the exact definitions first found in each file. */
export type ExactNames = ReadonlyMap<CandidateFile, ReadonlySet<string>>;

const MAX_LOOSE_DEFS = 20;
const MAX_LOOSE_INLINE_DEFS = 5;
const MAX_LOOSE_INLINE_TEST_DEFS = 3;

function isExact(def: LocatedDef): boolean {
  return def.score <= 1;
}

/**
 * Match every outline against `query`. `pinned` holds the exact definitions of the first collection: in a file outlined
 * again since then, the same qualified names must survive, so `Outer.A.save` never stands in for a removed `A.save`.
 */
export function collectDefs(
  files: readonly CandidateFile[],
  query: string,
  pinned: ExactNames,
): QueryDefs {
  const matched: LocatedDef[] = [];
  for (const file of files) {
    if (!file.outline) continue;
    const isMarkdown = file.outline.language === "markdown";
    const isPinned = file.reoutlined && pinned.size > 0;
    const requiredNames = isPinned ? pinned.get(file) : undefined;
    for (const entry of file.outline.entries) {
      const score = scoreDefinition(entry, query, isMarkdown);
      if (score === null) continue;
      if (isPinned && !(requiredNames ? requiredNames.has(entry.qualifiedName) : score <= 1))
        continue;
      matched.push({ file, entry, score });
    }
  }
  // Exactness ranks before `isTest`, so an exact test definition beats production substring helpers.
  matched.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.file.isTest !== b.file.isTest) return a.file.isTest ? 1 : -1;
    const byPath = a.file.relPath.localeCompare(b.file.relPath);
    return byPath !== 0 ? byPath : a.entry.startLine - b.entry.startLine;
  });
  const exact = matched.filter(isExact);
  return { matched, shown: exact.length > 0 ? exact : matched.slice(0, MAX_LOOSE_DEFS) };
}

export function exactNamesOf({ shown }: QueryDefs): ExactNames {
  const names = new Map<CandidateFile, Set<string>>();
  for (const { file, entry } of shown.filter(isExact)) {
    const known = names.get(file);
    if (known) known.add(entry.qualifiedName);
    else names.set(file, new Set([entry.qualifiedName]));
  }
  return names;
}

/** Definitions whose bodies are inlined: every exact one, else a few loose ones; production files when there are any. */
export function pickInlineDefs({ shown }: QueryDefs): readonly LocatedDef[] {
  const exact = shown.filter(isExact);
  const pool = exact.length > 0 ? exact : shown;
  const production = pool.filter((d) => !d.file.isTest);
  const picked = production.length > 0 ? production : pool;
  if (exact.length > 0) return picked;
  return picked.slice(
    0,
    production.length > 0 ? MAX_LOOSE_INLINE_DEFS : MAX_LOOSE_INLINE_TEST_DEFS,
  );
}
