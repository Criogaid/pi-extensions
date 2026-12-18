import { readUtf8TextFile } from "../lines.ts";
import { maskAstComments } from "../outline/comments.ts";
import { maskMarkdownHtmlComments } from "../outline/markdown.ts";
import { normalizeOperatorSpelling } from "../outline/names.ts";
import type { FileOutline, OutlineEntry } from "../outline/types.ts";
import { type CandidateFile, isMarkdownPath } from "./candidates.ts";
import { foldCase } from "./case-fold.ts";
import type { LocatedDef } from "./definitions.ts";
import { hasJsEscape } from "./js-escapes.ts";
import { isCommentOnlyLine, maskLexicalBlockComments, maskLexicalComments } from "./masking.ts";
import {
  buildLineProbe,
  buildOperatorProbe,
  buildQualifiedProbe,
  collectOccurrences,
  collectOccurrenceSpans,
  collectSubstringSpans,
  type ColumnSpan,
  type LineProbe,
  withTemplatesStripped,
} from "./probes.ts";
import {
  buildQualifiedPatterns,
  type PatternPair,
  patternPair,
  type QualifiedLanguage,
  qualifiedLanguageOf,
  type QualifiedPatterns,
} from "./qualified.ts";
import {
  buildOperatorFlexPattern,
  buildWordBoundaryRegExp,
  escapeRegex,
  OPERATOR_START,
  terminalIdentifier,
} from "./query.ts";
import type { RawMatch } from "./scan.ts";

/** A shorter reference line is shown in full regardless of which occurrence represents it. */
export const MAX_REF_SNIPPET_CHARS = 140;

/** 0: exact-case word; 1: case-insensitive word; 2: substring. */
type MatchTier = 0 | 1 | 2;

export interface RefHit {
  readonly file: CandidateFile;
  readonly line: RawMatch;
  /** Columns of the match in `line.text`. */
  readonly span: ColumnSpan;
  readonly tier: MatchTier;
  readonly enclosing: OutlineEntry | null;
  /** The match was found in comment-masked text. */
  readonly isInMaskedCode: boolean;
}

export interface RankedRefs {
  readonly hits: readonly RefHit[];
  /** How many looser matches were left out. */
  readonly looserCount: number;
  /** `looserCount` formatted for the REFS header. Empty when it is zero. */
  readonly looserNote: string;
  readonly hasCodeRefs: boolean;
}

/** Looseness accepted when a hit is checked again in comment-masked code. */
type CodeMatchMode = "exact" | "word" | "any";

interface LineView {
  /** The hit line on its own. */
  readonly line: LineProbe;
  /** Texts searched for occurrences; columns found in several of them count once. */
  readonly probes: readonly LineProbe[];
  readonly allowSubstring: boolean;
  readonly isInMaskedCode: boolean;
}

interface OperatorQuery {
  readonly pattern: PatternPair;
  readonly normalizedQuery: string;
  readonly normalizedTerm: string;
}

function buildOperatorQuery(query: string): OperatorQuery | null {
  const pattern = buildOperatorFlexPattern(query);
  if (pattern === null) return null;
  return {
    pattern: patternPair(`${OPERATOR_START}${pattern}`),
    normalizedQuery: normalizeOperatorSpelling(query).toLowerCase(),
    normalizedTerm: normalizeOperatorSpelling(terminalIdentifier(query)).toLowerCase(),
  };
}

function buildTermWordRegExp(query: string): RegExp {
  const term = terminalIdentifier(query);
  const operator = buildOperatorFlexPattern(term);
  return operator
    ? new RegExp(`${OPERATOR_START}${operator}`, "giu")
    : buildWordBoundaryRegExp(term, "gi");
}

/** A later declaration such as `operator new[]` whose spelling starts with the queried `operator new`. */
function isLongerOperator(
  name: string,
  { normalizedQuery, normalizedTerm }: OperatorQuery,
): boolean {
  const normalized = normalizeOperatorSpelling(name).toLowerCase();
  return (
    normalized !== normalizedTerm &&
    normalized !== normalizedQuery &&
    normalized.startsWith(normalizedTerm)
  );
}

/** Whether the line belongs to the doc comment directly above a matched definition. */
function isInAttachedDoc(line: number, defs: readonly OutlineEntry[]): boolean {
  return defs.some(
    (d) => d.docStartLine !== undefined && line >= d.docStartLine && line < d.startLine,
  );
}

interface LineBindings {
  readonly spans: readonly ColumnSpan[];
  /** Bindings whose columns are unknown (Markdown headings). */
  readonly unspannedCount: number;
}

/** Declaring occurrences on a line: matched definitions, their parameters, and longer operator declarations. */
function bindingsOnLine(
  line: number,
  defs: readonly OutlineEntry[],
  outline: FileOutline | undefined,
  operator: OperatorQuery | null,
): LineBindings {
  const spans: ColumnSpan[] = [];
  let unspannedCount = 0;
  const addName = (entry: OutlineEntry) => {
    if (entry.nameCol !== undefined && entry.nameEndCol !== undefined)
      spans.push([entry.nameCol, entry.nameEndCol]);
    else unspannedCount++;
  };
  for (const def of defs) {
    if (line === Math.max(def.startLine, def.nameLine)) addName(def);
    spans.push(...(def.paramSelfBindingSpans?.[line] ?? []));
  }
  if (operator !== null) {
    for (const entry of outline?.entries ?? []) {
      if (entry.nameLine === line && isLongerOperator(entry.name, operator)) addName(entry);
    }
  }
  return { spans, unspannedCount };
}

function lineSpan(entry: OutlineEntry): number {
  return entry.endLine - entry.startLine;
}

function columnSpan(entry: OutlineEntry): number {
  return entry.startLine === entry.endLine &&
    entry.startCol !== undefined &&
    entry.endCol !== undefined
    ? entry.endCol - entry.startCol
    : Infinity;
}

function containsPosition(entry: OutlineEntry, line: number, col: number): boolean {
  if (line < entry.startLine || line > entry.endLine) return false;
  if (entry.attrSpans && entry.attrSpans.length > 0) {
    return entry.attrSpans.some(
      (span) =>
        span.startLine <= line &&
        line <= span.endLine &&
        (span.startLine !== line || col >= span.startCol) &&
        (span.endLine !== line || span.endCol === undefined || col < span.endCol),
    );
  }
  if (entry.startLine === line && entry.startCol !== undefined && col < entry.startCol)
    return false;
  return !(entry.endLine === line && entry.endCol !== undefined && col >= entry.endCol);
}

function isInnerTo(entry: OutlineEntry, best: OutlineEntry): boolean {
  if (entry.depth !== best.depth) return entry.depth > best.depth;
  if (lineSpan(entry) !== lineSpan(best)) return lineSpan(entry) < lineSpan(best);
  return columnSpan(entry) < columnSpan(best);
}

function findEnclosingSymbol(
  outline: FileOutline | undefined,
  line: number,
  col: number,
): OutlineEntry | null {
  let best: OutlineEntry | null = null;
  for (const entry of outline?.entries ?? []) {
    if (containsPosition(entry, line, col) && (best === null || isInnerTo(entry, best)))
      best = entry;
  }
  return best;
}

/** Finds and ranks the references of one query. File texts derived for it are cached until it is dropped. */
export class RefFinder {
  readonly #queryLower: string;
  readonly #queryFolded: string;
  readonly #isQualified: boolean;
  readonly #segmentCount: number;
  readonly #operator: OperatorQuery | null;
  readonly #word: PatternPair;
  readonly #termWord: RegExp;
  readonly #qualified: QualifiedPatterns;
  readonly #identifiers: readonly RegExp[];
  readonly #lexicalLines = new Map<CandidateFile, readonly string[] | null>();
  readonly #codeLines = new Map<CandidateFile, readonly string[] | null>();
  readonly #mayHoldQualified = new Map<CandidateFile, boolean>();

  constructor(query: string) {
    this.#queryLower = query.toLowerCase();
    this.#queryFolded = foldCase(query);
    this.#operator = buildOperatorQuery(query);
    this.#isQualified = this.#operator === null && /\.|::/.test(query);
    this.#segmentCount = query.split(query.includes("::") ? "::" : ".").length;
    this.#word = {
      exact: buildWordBoundaryRegExp(query, "g"),
      ci: buildWordBoundaryRegExp(query, "gi"),
    };
    this.#termWord = buildTermWordRegExp(query);
    this.#qualified = buildQualifiedPatterns(query);
    this.#identifiers = (query.replace(/r#/g, "").match(/[\p{ID_Continue}$]+/gu) ?? []).map(
      (id) => new RegExp(escapeRegex(id), "iu"),
    );
  }

  async find(files: readonly CandidateFile[], defs: readonly LocatedDef[]): Promise<RefHit[]> {
    const exactDefs = new Map<CandidateFile, OutlineEntry[]>();
    for (const { file, entry, score } of defs) {
      if (score > 1) continue;
      const entries = exactDefs.get(file);
      if (entries) entries.push(entry);
      else exactDefs.set(file, [entry]);
    }
    const hits: RefHit[] = [];
    for (const file of files) {
      const fileDefs = exactDefs.get(file) ?? [];
      for (const line of file.hits) {
        if (isInAttachedDoc(line.line, fileDefs)) continue;
        hits.push(...(await this.#refsOnLine(file, line, fileDefs)));
      }
    }
    return hits;
  }

  /** One reference per distinct enclosing symbol on the line, all of the line's best tier. */
  async #refsOnLine(
    file: CandidateFile,
    line: RawMatch,
    defs: readonly OutlineEntry[],
  ): Promise<RefHit[]> {
    const isMarkdown = isMarkdownPath(file.absPath);
    const operator = isMarkdown ? null : this.#operator;
    const language = qualifiedLanguageOf(file.absPath);
    const view = operator
      ? this.#operatorView(file, line, operator)
      : await this.#plainView(file, line, language);
    if (view === null) return [];

    const { spans, unspannedCount } = bindingsOnLine(line.line, defs, file.outline, operator);
    if (unspannedCount > 0) {
      const counter = isMarkdown ? this.#word.ci : this.#termWord;
      if (collectOccurrences(counter, view.line, spans).length <= unspannedCount) return [];
    }

    const found = this.#bestOccurrences(view, this.#patternsFor(operator, language), spans);
    if (found === null) return [];
    const refs = new Map<string, RefHit>();
    // Only break ties among the selected, non-binding occurrences. A fresh search can pick a declaration
    // or a different caller on the same line. Markdown masking can shift columns, so require aligned text.
    const masked =
      found.spans.length > 1 && line.text.length > MAX_REF_SNIPPET_CHARS && file.outline
        ? (await this.#getCodeLines(file))?.[line.line - 1]
        : undefined;
    for (const span of found.spans) {
      const enclosing = findEnclosingSymbol(file.outline, line.line, span[0]);
      const key = enclosing
        ? `${enclosing.qualifiedName}:${enclosing.startLine}-${enclosing.endLine}:${enclosing.startCol ?? 0}`
        : "";
      const previous = refs.get(key);
      if (previous) {
        if (masked?.length !== line.text.length) continue;
        if (masked.slice(...previous.span).trim() || !masked.slice(...span).trim()) continue;
      }
      refs.set(key, {
        file,
        line,
        span,
        tier: found.tier,
        enclosing,
        isInMaskedCode: view.isInMaskedCode,
      });
    }
    return [...refs.values()];
  }

  #patternsFor(operator: OperatorQuery | null, language: QualifiedLanguage | null): PatternPair {
    return operator?.pattern ?? (language && this.#qualified[language]) ?? this.#word;
  }

  #bestOccurrences(
    view: LineView,
    patterns: PatternPair,
    bindings: readonly ColumnSpan[],
  ): { readonly tier: MatchTier; readonly spans: readonly ColumnSpan[] } | null {
    const collect = (re: RegExp) => {
      const byStart = new Map<number, ColumnSpan>();
      for (const span of view.probes.flatMap((probe) =>
        collectOccurrenceSpans(re, probe, bindings),
      )) {
        if (!byStart.has(span[0])) byStart.set(span[0], span);
      }
      return [...byStart.values()].sort((a, b) => a[0] - b[0]);
    };
    const exact = collect(patterns.exact);
    if (exact.length > 0) return { tier: 0, spans: exact };
    const ci = collect(patterns.ci);
    if (ci.length > 0) return { tier: 1, spans: ci };
    if (!view.allowSubstring) return null;
    const substring = collectSubstringSpans(view.line, this.#queryLower, bindings);
    return substring.length > 0 ? { tier: 2, spans: substring } : null;
  }

  #operatorView(
    file: CandidateFile,
    { line, text }: RawMatch,
    { pattern }: OperatorQuery,
  ): LineView | null {
    const maskedLines = this.#getLexicalLines(file);
    let probe: LineProbe;
    if (!maskedLines) {
      probe = buildLineProbe(isCommentOnlyLine(text) ? text : maskLexicalBlockComments(text), null);
    } else {
      const masked = maskedLines[line - 1];
      probe =
        /\boperator\b/.test(masked) || masked.endsWith("\\")
          ? buildOperatorProbe(maskedLines, line - 1)
          : buildLineProbe(masked, null);
    }
    if (collectOccurrences(pattern.ci, probe, []).length === 0) return null;
    return {
      line: probe,
      probes: [probe],
      allowSubstring: false,
      isInMaskedCode: maskedLines !== null,
    };
  }

  #mentionsQuery(text: string): boolean {
    return (
      text.toLowerCase().includes(this.#queryLower) || foldCase(text).includes(this.#queryFolded)
    );
  }

  async #plainView(
    file: CandidateFile,
    hit: RawMatch,
    language: QualifiedLanguage | null,
  ): Promise<LineView | null> {
    const line = buildLineProbe(hit.text, language);
    const hasPlainHit =
      this.#mentionsQuery(hit.text) || (line.columns !== null && this.#mentionsQuery(line.text));
    const plain = hasPlainHit
      ? { line, probes: [line], allowSubstring: true, isInMaskedCode: false }
      : null;
    const qualified = language && this.#qualified[language];
    if (!language || !qualified) return plain;
    // One line can mix a plain call with a templated (`Box::make() + Box<int>::make()`) or bracketed one.
    const mayMixSpellings =
      (language === "cpp" && hit.text.includes("<")) ||
      (language === "js" && /\[|\?\./.test(hit.text));
    if (hasPlainHit ? !mayMixSpellings : !this.#mayContainQualifiedMatch(file, language))
      return plain;

    const codeLines = await this.#getCodeLines(file);
    const isInMaskedCode = codeLines !== null && hit.line <= codeLines.length;
    const probe = isInMaskedCode
      ? buildQualifiedProbe(codeLines, hit.line - 1, this.#segmentCount, language)
      : withTemplatesStripped(line, language);
    if (collectOccurrences(qualified.ci, probe, []).length === 0) return plain;
    // Stripping template arguments hides references inside them (`Box<api::value>::make()`), so keep the plain line too.
    const probes = language === "cpp" && hasPlainHit ? [probe, line] : [probe];
    return { line, probes, allowSubstring: false, isInMaskedCode };
  }

  /**
   * Comment masking and template blanking only remove text, so a qualified match needs every identifier of the query in
   * the raw file. JS escapes can spell an identifier differently, so files holding them always qualify.
   */
  #mayContainQualifiedMatch(file: CandidateFile, language: QualifiedLanguage): boolean {
    const known = this.#mayHoldQualified.get(file);
    if (known !== undefined) return known;
    const text = readFileText(file);
    // An unreadable file is judged by its scanned hit lines.
    const may =
      text === null ||
      (language === "js" && hasJsEscape(text)) ||
      this.#identifiers.every((re) => re.test(text));
    this.#mayHoldQualified.set(file, may);
    return may;
  }

  /** Lines of the validated snapshot with comments masked by a lexical scan that tracks strings across lines. */
  #getLexicalLines(file: CandidateFile): readonly string[] | null {
    let lines = this.#lexicalLines.get(file);
    if (lines === undefined) {
      lines =
        file.source === undefined ? null : maskLexicalComments(file.source, true).split(/\r?\n/);
      this.#lexicalLines.set(file, lines);
    }
    return lines;
  }

  /** Lines with comments masked by the file's own parser, or null when the file cannot be read. */
  async #getCodeLines(file: CandidateFile): Promise<readonly string[] | null> {
    let lines = this.#codeLines.get(file);
    if (lines === undefined) {
      const text = readFileText(file);
      lines = text === null ? null : (await maskComments(file, text)).split(/\r?\n/);
      this.#codeLines.set(file, lines);
    }
    return lines;
  }

  /** Columns where the hit line mentions the query outside comments, for the first pattern that does. */
  async #codeSpans(hit: RefHit, mode: CodeMatchMode): Promise<readonly ColumnSpan[]> {
    if (hit.isInMaskedCode) return mode !== "exact" || hit.tier === 0 ? [hit.span] : [];
    const side = mode === "exact" ? "exact" : "ci";
    const codeLines = await this.#getCodeLines(hit.file);
    const codeLine = codeLines?.[hit.line.line - 1];
    const language = qualifiedLanguageOf(hit.file.absPath);
    const qualified = language && this.#qualified[language]?.[side];
    if (codeLines && codeLine !== undefined) {
      if (this.#operator && !isMarkdownPath(hit.file.absPath)) {
        const probe = buildOperatorProbe(codeLines, hit.line.line - 1);
        const spans = collectOccurrenceSpans(this.#operator.pattern[side], probe, []);
        if (spans.length > 0) return spans;
      }
      if (language && qualified) {
        const probe = buildQualifiedProbe(
          codeLines,
          hit.line.line - 1,
          this.#segmentCount,
          language,
        );
        const spans = collectOccurrenceSpans(qualified, probe, []);
        if (spans.length > 0) return spans;
      }
    }
    const probe = buildLineProbe(codeLine ?? hit.line.text, language);
    const word = (this.#operator?.pattern ?? this.#word)[side];
    for (const pattern of qualified ? [word, qualified] : [word]) {
      const spans = collectOccurrenceSpans(pattern, probe, []);
      if (spans.length > 0) return spans;
    }
    const allowSubstring = mode === "any" && !this.#isQualified && !this.#operator;
    return allowSubstring ? collectSubstringSpans(probe, this.#queryLower, []) : [];
  }

  async #hasCodeHit(hits: readonly RefHit[], mode: CodeMatchMode): Promise<boolean> {
    for (const hit of hits) {
      if ((await this.#codeSpans(hit, mode)).length > 0) return true;
    }
    return false;
  }

  /** Hits outside comments, moved from a mention in a comment to one in the code of the same enclosing symbol. */
  async #keepCodeHits(hits: readonly RefHit[], mode: CodeMatchMode): Promise<RefHit[]> {
    const kept: RefHit[] = [];
    for (const hit of hits) {
      const spans = await this.#codeSpans(hit, mode);
      if (spans.length === 0) continue;
      const { file, line, enclosing } = hit;
      // Masking a Markdown line inside a list or quote also strips its marker, which shifts the columns.
      const isAligned =
        (await this.#getCodeLines(file))?.[line.line - 1]?.length === line.text.length;
      const span = isAligned
        ? spans.find(([start]) => findEnclosingSymbol(file.outline, line.line, start) === enclosing)
        : undefined;
      kept.push(span ? { ...hit, span } : hit);
    }
    return kept;
  }

  /**
   * Keep the best tier. When all of its mentions sit in comments (`targetSymbol(); // TargetSymbol`), promote looser
   * hits that are in code. `classifyAll` checks for comments even when nothing looser could be promoted.
   */
  async rank(hits: readonly RefHit[], classifyAll: boolean): Promise<RankedRefs> {
    const exact = hits.filter((h) => h.tier === 0);
    const words = hits.filter((h) => h.tier <= 1);
    const [best, mode, looserKind] =
      exact.length > 0
        ? ([exact, "exact", "case-insensitive/substring"] as const)
        : words.length > 0
          ? ([words, "word", "substring"] as const)
          : ([hits, "any", ""] as const);
    const note = (count: number, kind: string) => (count > 0 ? ` (+${count} ${kind})` : "");
    const looserCount = hits.length - best.length;
    const hasCodeRefs =
      best.length > 0 &&
      ((looserCount === 0 && !classifyAll) || (await this.#hasCodeHit(best, mode)));
    if (!hasCodeRefs && best.length > 0) {
      const codeWords = mode === "exact" ? await this.#keepCodeHits(words, "word") : [];
      if (codeWords.length > 0) {
        const substringCount = hits.length - words.length;
        return {
          hits: codeWords,
          looserCount: substringCount,
          looserNote: note(substringCount, "substring"),
          hasCodeRefs: true,
        };
      }
      const codeHits = await this.#keepCodeHits(hits, "any");
      if (codeHits.length > 0)
        return { hits: codeHits, looserCount: 0, looserNote: "", hasCodeRefs: true };
    }
    return { hits: best, looserCount, looserNote: note(looserCount, looserKind), hasCodeRefs };
  }
}

function readFileText(file: CandidateFile): string | null {
  if (file.source !== undefined) return file.source;
  try {
    return readUtf8TextFile(file.absPath, file.relPath);
  } catch {
    // The file disappeared after the scan; callers fall back to its scanned lines.
    return null;
  }
}

/** File types without a parser are plain text and stay unmasked. */
async function maskComments(file: CandidateFile, text: string): Promise<string> {
  if (isMarkdownPath(file.relPath)) return maskMarkdownHtmlComments(text);
  try {
    return (await maskAstComments(file.absPath, text)) ?? text;
  } catch {
    // A parser failure leaves the text as it is, like an unsupported file type.
    return text;
  }
}
