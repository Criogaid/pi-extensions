import { throwIfAborted } from "../abort.ts";
import { MAX_OUTLINE_DEPTH, outlineFile } from "../outline.ts";
import { isOutlineSupportedPath } from "../outline/languages.ts";
import type { FileOutline } from "../outline/types.ts";
import { buildDefShapeRegExp, scoreDefinition } from "./definitions.ts";
import { isCommentOnlyLine, maskLexicalBlockComments } from "./masking.ts";
import {
  buildOperatorFlexPattern,
  buildWordBoundaryRegExp,
  CS_DTOR_RE,
  CS_IDENTIFIER_END,
  escapeRegex,
  OPERATOR_START,
  ownerIdentifier,
  terminalIdentifier,
} from "./query.ts";
import type { RawMatch } from "./scan.ts";

/** Parseable files one locate pass parses; the rest only contribute scanned references. */
export const MAX_PARSED_FILES = 80;
const MD_PREOUTLINE_CONCURRENCY = 32;
/** Markdown candidates beyond this count are pre-outlined without keeping their text. */
const MAX_PREOUTLINED_MD_SOURCES = 200;

/** One file with scan hits. The mutable fields always describe a single snapshot of the file. */
export interface CandidateFile {
  readonly absPath: string;
  readonly relPath: string;
  readonly isTest: boolean;
  readonly parseable: boolean;
  hits: readonly RawMatch[];
  /** `hits` were rebuilt from a validated read of the whole file. */
  synced: boolean;
  outline?: FileOutline;
  /** Validated full text kept for inlining or masking comments when selecting references. */
  source?: string;
  /** `outline` was rebuilt because the file changed after its first outline. */
  reoutlined: boolean;
}

export function isMarkdownPath(path: string): boolean {
  return /\.mdx?$/i.test(path);
}

function isTestFile(relPath: string): boolean {
  const p = relPath.toLowerCase();
  return (
    /(?:^|\/)(?:tests?|__tests__|spec|specs|testdata|fixtures)\//.test(p) ||
    /(?:_test\.go|\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|_test\.rs|_test\.py|test_[^/]+\.py|tests?\.cs|test\.java)$/.test(
      p,
    )
  );
}

/** Group scan hits by file in presentation order: production files before tests, then by path. */
export function groupByFile(matches: readonly RawMatch[]): CandidateFile[] {
  const hitsByPath = new Map<string, RawMatch[]>();
  for (const m of matches) {
    const hits = hitsByPath.get(m.absPath);
    if (hits) hits.push(m);
    else hitsByPath.set(m.absPath, [m]);
  }
  const files = [...hitsByPath].map(
    ([absPath, hits]): CandidateFile => ({
      absPath,
      relPath: hits[0].relPath,
      isTest: isTestFile(hits[0].relPath),
      parseable: isOutlineSupportedPath(absPath),
      hits,
      synced: false,
      reoutlined: false,
    }),
  );
  return files.sort((a, b) => {
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1;
    return a.relPath.localeCompare(b.relPath);
  });
}

/**
 * Outline every Markdown candidate with the CommonMark parser, so a fenced `# Heading` example never ranks as a
 * definition and Setext or blockquoted headings rank like ATX ones.
 */
async function preOutlineMarkdown(
  files: readonly CandidateFile[],
  keepText: boolean,
  signal: AbortSignal | undefined,
): Promise<Map<CandidateFile, FileOutline>> {
  const outlines = new Map<CandidateFile, FileOutline>();
  const includeSource = keepText && files.length <= MAX_PREOUTLINED_MD_SOURCES;
  for (let i = 0; i < files.length; i += MD_PREOUTLINE_CONCURRENCY) {
    throwIfAborted(signal);
    await Promise.all(
      files.slice(i, i + MD_PREOUTLINE_CONCURRENCY).map(async (file) => {
        try {
          outlines.set(
            file,
            await outlineFile(file.absPath, {
              displayPath: file.relPath,
              maxDepth: MAX_OUTLINE_DEPTH,
              includeSource,
            }),
          );
        } catch {
          // An unreadable file gets no definition evidence and loses its hits when hits are validated.
        }
      }),
    );
  }
  return outlines;
}

/** How likely a file defines the queried symbol. A lower tier is stronger. */
interface FileEvidence {
  readonly tier: number;
  readonly hasOwnerDef: boolean;
  readonly exactWordHits: number;
  readonly termMentions: number;
}

type EvidenceOf = (file: CandidateFile) => FileEvidence | null;

/** Tier 0: exact heading; 1: heading up to case; 4: partial heading or body text. */
function markdownEvidence(
  query: string,
  outlines: ReadonlyMap<CandidateFile, FileOutline>,
): EvidenceOf {
  const termLower = terminalIdentifier(query).toLowerCase();
  return (file) => {
    let tier = 4;
    let exactWordHits = 0;
    let termMentions = 0;
    for (const entry of outlines.get(file)?.entries ?? []) {
      const score = scoreDefinition(entry, query, true);
      if (score === null) continue;
      termMentions++;
      if (score <= 1) {
        exactWordHits++;
        tier = Math.min(tier, score);
      }
    }
    for (const hit of file.hits) {
      if (hit.text.toLowerCase().includes(termLower)) termMentions++;
    }
    return termMentions === 0 ? null : { tier, hasOwnerDef: false, exactWordHits, termMentions };
  };
}

/** Whole-word or operator matcher for `term`, tested on one line of code. */
function buildTermRegExp(term: string): RegExp {
  const operator = buildOperatorFlexPattern(term);
  return operator
    ? new RegExp(`${OPERATOR_START}${operator}`, "u")
    : buildWordBoundaryRegExp(term, "");
}

/** Whether a line mentions `term` at all, in any case and including comments. */
function buildMentionTest(term: string): (text: string) => boolean {
  const operator = buildOperatorFlexPattern(term);
  const destructor = CS_DTOR_RE.exec(term);
  const re = operator
    ? new RegExp(`${OPERATOR_START}${operator}`, "iu")
    : destructor
      ? new RegExp(`~@?${escapeRegex(destructor[1])}${CS_IDENTIFIER_END}`, "iu")
      : null;
  if (re) return (text) => re.test(text);
  const termLower = term.toLowerCase();
  return (text) => text.toLowerCase().includes(termLower);
}

function codeEvidence(query: string): EvidenceOf {
  const term = terminalIdentifier(query);
  const owner = ownerIdentifier(query);
  const isOperator = buildOperatorFlexPattern(term) !== null;
  const mentionsTerm = buildMentionTest(term);
  const exactDef = buildDefShapeRegExp(term, false);
  const ciDef = buildDefShapeRegExp(term, true);
  const exactWord = buildTermRegExp(term);
  const ownerWord = owner ? buildWordBoundaryRegExp(owner, "") : null;
  const ownerDef = owner ? buildDefShapeRegExp(owner, false) : null;

  return (file) => {
    let hasExactDef = false;
    let hasCiDef = false;
    let hasOwnerDef = false;
    let hasOwnerWord = false;
    let exactWordHits = 0;
    let termMentions = 0;
    for (const { text } of file.hits) {
      const isComment = isCommentOnlyLine(text);
      const isOwnerDef = !isComment && ownerDef !== null && ownerDef.test(text);
      if (isOwnerDef) hasOwnerDef = true;
      if (isOwnerDef || ownerWord?.test(text)) hasOwnerWord = true;
      const code = isOperator && !isComment ? maskLexicalBlockComments(text) : text;
      if (mentionsTerm(code)) termMentions++;
      if (isComment) continue;
      if (exactDef.test(code)) {
        hasExactDef = true;
        exactWordHits++;
      } else if (ciDef.test(code)) {
        hasCiDef = true;
      } else if (exactWord.test(code)) {
        exactWordHits++;
      }
    }
    if (termMentions === 0) return null;
    const shapeTier = hasExactDef ? 0 : hasCiDef ? 1 : exactWordHits > 0 ? 2 : 3;
    // A qualified query also wants its owner in the file. A comment or partial mention stays last either way.
    const tier =
      owner === null ? shapeTier : shapeTier === 3 ? 4 : shapeTier + (hasOwnerWord ? 0 : 1);
    return { tier, hasOwnerDef, exactWordHits, termMentions };
  };
}

/** Candidates that mention `query`, most likely definition file first. */
function rankForQuery(
  query: string,
  files: readonly CandidateFile[],
  mdOutlines: ReadonlyMap<CandidateFile, FileOutline>,
): CandidateFile[] {
  const ofMarkdown = markdownEvidence(query, mdOutlines);
  const ofCode = codeEvidence(query);
  const stems = [terminalIdentifier(query), ownerIdentifier(query)]
    .filter((s) => s !== null)
    .map((s) => s.toLowerCase());
  const ranked = files.flatMap((file) => {
    const evidence = isMarkdownPath(file.relPath) ? ofMarkdown(file) : ofCode(file);
    if (evidence === null) return [];
    const baseName = file.relPath.slice(file.relPath.lastIndexOf("/") + 1).toLowerCase();
    return [
      { file, ...evidence, isNamedAfterQuery: stems.some((stem) => baseName.includes(stem)) },
    ];
  });
  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.hasOwnerDef !== b.hasOwnerDef) return a.hasOwnerDef ? -1 : 1;
    if (a.file.isTest !== b.file.isTest) return a.file.isTest ? 1 : -1;
    if (a.isNamedAfterQuery !== b.isNamedAfterQuery) return a.isNamedAfterQuery ? -1 : 1;
    if (a.exactWordHits !== b.exactWordHits) return b.exactWordHits - a.exactWordHits;
    if (a.termMentions !== b.termMentions) return b.termMentions - a.termMentions;
    return a.file.relPath.localeCompare(b.file.relPath);
  });
  return ranked.map((r) => r.file);
}

/** Add the first file of `queue` that is not chosen yet. */
function takeNext(queue: Iterator<CandidateFile>, chosen: Set<CandidateFile>): boolean {
  for (let next = queue.next(); !next.done; next = queue.next()) {
    if (chosen.has(next.value)) continue;
    chosen.add(next.value);
    return true;
  }
  return false;
}

export interface ParseSelection {
  readonly files: readonly CandidateFile[];
  readonly skippedCount: number;
  /** Outlines already built while ranking. */
  readonly mdOutlines: ReadonlyMap<CandidateFile, FileOutline>;
}

/**
 * Choose the files to parse. Beyond `MAX_PARSED_FILES`, the queries take turns picking their strongest remaining file,
 * so no query starves another.
 */
export async function selectFilesToParse(
  queries: readonly string[],
  candidates: readonly CandidateFile[],
  keepText: boolean,
  signal: AbortSignal | undefined,
): Promise<ParseSelection> {
  const parseable = candidates.filter((f) => f.parseable);
  if (parseable.length <= MAX_PARSED_FILES)
    return { files: parseable, skippedCount: 0, mdOutlines: new Map() };

  const mdOutlines = await preOutlineMarkdown(
    parseable.filter((f) => isMarkdownPath(f.relPath)),
    keepText,
    signal,
  );
  const rankings = queries.map((q) => rankForQuery(q, parseable, mdOutlines));
  const chosen = new Set<CandidateFile>();
  const queues = rankings.map((ranking) => ranking.values());
  for (let progressed = true; progressed; ) {
    progressed = false;
    for (const queue of queues) {
      if (chosen.size < MAX_PARSED_FILES && takeNext(queue, chosen)) progressed = true;
    }
  }
  for (const file of parseable) {
    if (chosen.size >= MAX_PARSED_FILES) break;
    chosen.add(file);
  }
  return { files: [...chosen], skippedCount: parseable.length - chosen.size, mdOutlines };
}
