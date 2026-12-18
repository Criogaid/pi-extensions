import { statSync } from "node:fs";
import { resolve } from "node:path";
import { throwIfAborted } from "./abort.ts";
import { CodeMapError, type Failure, failureOf, formatFailure } from "./errors.ts";
import { DEFAULT_HASH_LEN, resolveToolPath } from "./lines.ts";
import { groupByFile, MAX_PARSED_FILES, selectFilesToParse } from "./locate/candidates.ts";
import {
  collectDefs,
  exactNamesOf,
  type ExactNames,
  pickInlineDefs,
  type QueryDefs,
} from "./locate/definitions.ts";
import {
  type BodyPage,
  groupByText,
  type InlineDef,
  pageBodies,
  type PagedBodies,
  renderBodies,
} from "./locate/inline-bodies.ts";
import { RefFinder } from "./locate/refs.ts";
import {
  type RefGroup,
  renderDefs,
  renderIndex,
  renderRefs,
  SCAN_FILE_LIMIT,
  type SelectedRefs,
  selectRefs,
} from "./locate/render.ts";
import { buildScanPlan } from "./locate/scan-plan.ts";
import { MAX_SCAN_FILE_BYTES, toDisplayPath } from "./locate/scan.ts";
import { scanCandidates } from "./locate/scan-rg.ts";
import { SnapshotLoader } from "./locate/snapshots.ts";
import type { OutlineEntry } from "./outline/types.ts";
import type { FilePlacement } from "./output-layout.ts";
import { clampText, utf8Bytes } from "./text.ts";

export interface LocateOptions {
  readonly cwd: string;
  readonly queries: readonly string[];
  readonly path?: string;
  readonly glob?: readonly string[];
  readonly include?: "defs" | "refs" | "both";
  /** When true, inline the full bodies of top matched definitions in the same response. */
  readonly readDefs?: boolean;
  /** When `readDefs` is true, emit `@criogaid/pi-hashline-edit`-compatible `LINE#HASH§` anchors. */
  readonly anchors?: boolean;
  readonly hashLen?: number;
  readonly maxRefsPerQuery?: number;
  /** In UTF-8 bytes. */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface LocateResult {
  readonly text: string;
  readonly totalDefs: number;
  readonly totalRefs: number;
  readonly omittedBodies: number;
  readonly candidateFiles: number;
  readonly truncated: boolean;
}

export interface ReportedDef {
  readonly path: string;
  readonly entry: OutlineEntry;
  /** Index in `LocateReport.bodies`. */
  readonly bodyIndex?: number;
}

/** What one query found, before any output budget. */
export interface QueryReport {
  readonly query: string;
  /** Set when definitions were requested. */
  readonly defs?: readonly ReportedDef[];
  readonly omittedDefs: number;
  /** Set when references were requested. */
  readonly refs?: readonly RefGroup[];
  readonly omittedRefs: number;
}

/** The records behind the text of one call. */
export interface LocateReport {
  readonly queries: readonly QueryReport[];
  /** Set when bodies were requested. */
  readonly bodies?: readonly BodyPage[];
  readonly omittedBodies: number;
  /** Files one pass may scan, when a pass reached that limit. */
  readonly scanLimit?: number;
  /** Files one pass may parse, when a pass reached that limit. */
  readonly parseLimit?: number;
  /** A pass reached its limit on matching lines per file or per scan. */
  readonly matchLimit: boolean;
  /** Files whose definitions were dropped because they could not be read again for their bodies. */
  readonly failedFiles: readonly Failure[];
}

const DEFAULT_MAX_REFS_PER_QUERY = 20;
/** UTF-16 code units of one call's text, and separately of its bodies as records. */
/** What one locate call returns at most, in UTF-8 bytes, unless the caller passes `maxBytes`. */
export const LOCATE_MAX_BYTES = 24_000;
/** Share of the text that notes about failed files and partial scans may take from the index. */
const MAX_NOTES_SHARE = 0.25;

/** `LocateOptions` with every default applied. */
interface LocateRequest {
  readonly cwd: string;
  readonly targetPath: string;
  /** The caller named `path`, so unresolved queries are retried without ignore rules. */
  readonly hasExplicitPath: boolean;
  readonly queries: readonly string[];
  readonly globs: readonly string[] | undefined;
  readonly showDefs: boolean;
  readonly showRefs: boolean;
  readonly readDefs: boolean;
  readonly anchors: boolean;
  readonly hashLen: number;
  readonly maxRefsPerQuery: number;
  /** In UTF-8 bytes. */
  readonly maxBytes: number;
  readonly signal: AbortSignal | undefined;
}

function resolveRequest(options: LocateOptions): LocateRequest {
  // Trim ASCII whitespace only, so significant Unicode whitespace (U+00A0 in a Markdown title) survives.
  const queries = [
    ...new Set(
      options.queries
        .map((q) => q.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""))
        .filter((q) => q.length > 0),
    ),
  ];
  if (queries.length === 0) {
    throw new CodeMapError("INVALID_ARGUMENTS", "locate requires at least one non-empty query.");
  }
  for (const [i, pattern] of options.glob?.entries() ?? []) {
    if (pattern.includes("\\")) {
      throw new CodeMapError(
        "INVALID_ARGUMENTS",
        `glob[${i}] (${JSON.stringify(pattern)}) contains a backslash. Use / as the separator and a bracket class such as [[] for a literal bracket.`,
      );
    }
  }
  const targetPath = options.path
    ? resolveToolPath(options.cwd, options.path)
    : resolve(options.cwd);
  const include = options.include ?? "both";
  return {
    cwd: options.cwd,
    targetPath,
    hasExplicitPath: Boolean(options.path),
    queries,
    globs: options.glob,
    showDefs: include !== "refs",
    showRefs: include !== "defs",
    readDefs: options.readDefs ?? false,
    anchors: options.anchors ?? false,
    hashLen: options.hashLen ?? DEFAULT_HASH_LEN,
    maxRefsPerQuery: options.maxRefsPerQuery ?? DEFAULT_MAX_REFS_PER_QUERY,
    maxBytes: options.maxBytes ?? LOCATE_MAX_BYTES,
    signal: options.signal,
  };
}

interface QueryResult {
  readonly query: string;
  readonly defs: QueryDefs;
  /** Set when references were requested. */
  readonly refs: SelectedRefs | undefined;
  /** The query resolved to a definition or a reference outside comments, whichever the caller asked for. */
  readonly hasCodeResults: boolean;
  readonly inlineDefs: readonly InlineDef[];
}

interface PassResult {
  readonly rawMatchCount: number;
  readonly hitCap: boolean;
  readonly fileLimit: number | undefined;
  readonly unparsedCount: number;
  readonly filePaths: readonly string[];
  /** Files that could not be read for inlining, by absolute path. */
  readonly inlineErrors: ReadonlyMap<string, Failure>;
  readonly results: readonly QueryResult[];
}

/** Scan, parse and resolve `queries` once, with or without ignore rules. */
async function runPass(
  request: LocateRequest,
  queries: readonly string[],
  noIgnore: boolean,
): Promise<PassResult> {
  const { cwd, targetPath, globs, showDefs, showRefs, readDefs, signal } = request;
  const plan = buildScanPlan(queries);
  const scan = await scanCandidates({ cwd, targetPath, plan, globs, noIgnore, signal });
  throwIfAborted(signal);
  const files = groupByFile(scan.matches);
  const selection = await selectFilesToParse(queries, files, readDefs || showRefs, signal);
  const loader = new SnapshotLoader(queries, plan, { refs: showRefs, bodies: readDefs }, signal);
  await loader.parse(selection);

  let pinned: readonly ExactNames[] = queries.map(() => new Map());
  const collectAll = () => queries.map((query, i) => collectDefs(files, query, pinned[i]));
  let defsByQuery: readonly QueryDefs[] = collectAll();
  pinned = defsByQuery.map(exactNamesOf);

  // Validating one file can drop its definitions and expose others, so repeat until every picked body has its text.
  const inlineErrors = new Map<string, Failure>();
  for (let changed = readDefs; changed; ) {
    changed = false;
    const unread = new Set(
      defsByQuery
        .flatMap(pickInlineDefs)
        .flatMap(({ file }) => (file.source === undefined ? [file] : [])),
    );
    for (const file of unread) {
      try {
        if (await loader.refresh(file)) changed = true;
      } catch (err) {
        inlineErrors.set(file.absPath, { ...failureOf(err), path: file.relPath });
        loader.drop(file);
        changed = true;
      }
    }
    if (changed) defsByQuery = collectAll();
  }
  if (showRefs) {
    const changed = await loader.syncParsedHits(selection.files);
    if (scan.usedRipgrep) loader.syncUnparsedHits(files);
    if (changed) defsByQuery = collectAll();
  }

  const results: QueryResult[] = [];
  for (const [i, query] of queries.entries()) {
    const defs = defsByQuery[i];
    const defCount = defs.matched.length;
    let refs: SelectedRefs | undefined;
    let hasCodeRefs = false;
    if (showRefs) {
      const finder = new RefFinder(query);
      const willRetryUnresolved = request.hasExplicitPath && !noIgnore && defCount === 0;
      const ranked = await finder.rank(await finder.find(files, defs.matched), willRetryUnresolved);
      refs = selectRefs(ranked, request.maxRefsPerQuery);
      hasCodeRefs = ranked.hasCodeRefs;
    }
    results.push({
      query,
      defs,
      refs,
      hasCodeResults: hasCodeRefs || (showDefs && defCount > 0),
      inlineDefs: readDefs
        ? pickInlineDefs(defs).map((def) => ({
            def,
            // biome-ignore lint/style/noNonNullAssertion: with `readDefs`, the loops above gave every file that still has an outline its text.
            source: def.file.source!,
          }))
        : [],
    });
  }
  return {
    rawMatchCount: scan.matches.length,
    hitCap: scan.hitCap || loader.hitCap,
    fileLimit: scan.fileLimit,
    unparsedCount: selection.skippedCount,
    filePaths: files.map((f) => f.absPath),
    inlineErrors,
    results,
  };
}

/** Both passes over the request's queries, with one result per query. */
interface ResolvedQueries {
  readonly passes: readonly PassResult[];
  readonly results: readonly QueryResult[];
}

/**
 * Resolve every query under the ignore rules. When the caller named `path`, queries without a definition or a reference
 * outside comments are retried without them; resolved queries never pick up ignored files.
 */
async function resolveQueries(request: LocateRequest): Promise<ResolvedQueries> {
  const first = await runPass(request, request.queries, false);
  const unresolved = request.queries.filter((_, i) => !first.results[i].hasCodeResults);
  if (!request.hasExplicitPath || unresolved.length === 0)
    return { passes: [first], results: first.results };

  const retry = await runPass(request, unresolved, true);
  const results = request.queries.map((query, i) => {
    const before = first.results[i];
    const retryIndex = unresolved.indexOf(query);
    if (retryIndex === -1) return before;
    const after = retry.results[retryIndex];
    const isBetter = after.hasCodeResults || (refCountOf(after) > 0 && refCountOf(before) === 0);
    return isBetter || first.rawMatchCount === 0 ? after : before;
  });
  return { passes: [first, retry], results };
}

function refCountOf({ refs }: QueryResult): number {
  return refs?.totalCount ?? 0;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** The limits that left parts of the requested scope out. */
interface ScanLimits {
  readonly unparsedCount: number;
  readonly matchLimit: boolean;
  readonly scanLimit: number | undefined;
}

function scanLimitsOf(passes: readonly PassResult[]): ScanLimits {
  return {
    unparsedCount: sum(passes.map((p) => p.unparsedCount)),
    matchLimit: passes.some((p) => p.hitCap),
    scanLimit: passes.find((p) => p.fileLimit !== undefined)?.fileLimit,
  };
}

/** Why the scan is incomplete, or null when it covered everything. */
function partialScanReason({ unparsedCount, matchLimit, scanLimit }: ScanLimits): string | null {
  const reasons = [
    ...(unparsedCount > 0
      ? [`${unparsedCount} additional source file(s) not parsed past ${MAX_PARSED_FILES}-file cap`]
      : []),
    ...(matchLimit ? ["per-file/scan match cap reached"] : []),
    ...(scanLimit !== undefined ? [`${scanLimit}-file scan cap reached`] : []),
  ];
  return reasons.length > 0 ? reasons.join("; ") : null;
}

function reportQuery(
  result: QueryResult,
  { showDefs }: LocateRequest,
  indexOf: PagedBodies["indexOf"],
): QueryReport {
  const { query, defs, refs } = result;
  return {
    query,
    ...(showDefs
      ? {
          defs: defs.shown.map((def) => {
            const bodyIndex = indexOf(def);
            return {
              path: def.file.relPath,
              entry: def.entry,
              ...(bodyIndex !== undefined ? { bodyIndex } : {}),
            };
          }),
        }
      : {}),
    omittedDefs: showDefs ? defs.matched.length - defs.shown.length : 0,
    ...(refs ? { refs: refs.groups } : {}),
    omittedRefs: refs ? refs.omittedCount + refs.looserCount : 0,
  };
}

function renderQuery(
  { query, defs, refs }: QueryResult,
  { queries, showDefs }: LocateRequest,
): string[] {
  return [
    ...(queries.length > 1 ? [`=== locate: ${query} ===`] : []),
    ...(showDefs ? renderDefs(defs) : []),
    ...(refs ? renderRefs(refs) : []),
  ];
}

/**
 * Repo-scale structural symbol locator: runs one ripgrep candidate scan, parses candidate files
 * with cached Tree-sitter WASM outlines, separates exact/ranked definitions from references
 * grouped by enclosing symbol, and optionally inlines definition bodies in the same call.
 */
export async function locateSymbols(options: LocateOptions): Promise<LocateResult> {
  const { files: _files, report: _report, ...result } = await locateSymbolsWithLayout(options);
  return result;
}

export async function locateSymbolsWithLayout(
  options: LocateOptions,
): Promise<
  LocateResult & { readonly files: readonly FilePlacement[]; readonly report: LocateReport }
> {
  throwIfAborted(options.signal);
  const request = resolveRequest(options);
  const { cwd, targetPath, maxBytes } = request;
  const target = statSync(targetPath, { throwIfNoEntry: false });
  if (!target)
    throw new CodeMapError("PATH_NOT_FOUND", options.path ?? targetPath, {
      path: options.path ?? targetPath,
    });
  if (target.isFile() && target.size > MAX_SCAN_FILE_BYTES) {
    const path = toDisplayPath(cwd, targetPath);
    throw new CodeMapError(
      "FILE_TOO_LARGE",
      `${path} (${target.size} bytes) was not searched (over ${SCAN_FILE_LIMIT}).`,
      { path, maxBytes: MAX_SCAN_FILE_BYTES },
    );
  }
  const { passes, results } = await resolveQueries(request);
  throwIfAborted(request.signal);
  const limits = scanLimitsOf(passes);
  const partialReason = partialScanReason(limits);
  const partialNote = partialReason
    ? `[... partial scan: ${partialReason}; narrow path/glob for complete results]`
    : "";

  const format = { anchors: request.anchors, hashLen: request.hashLen };
  const inlineFiles = groupByText(results.flatMap((r) => r.inlineDefs));
  const failedFiles = [...new Map(passes.flatMap((p) => [...p.inlineErrors])).values()];
  const paged = pageBodies(inlineFiles, format, maxBytes);
  const report: LocateReport = {
    queries: results.map((result) => reportQuery(result, request, paged.indexOf)),
    ...(request.readDefs ? { bodies: paged.bodies } : {}),
    omittedBodies: paged.omitted,
    ...(limits.scanLimit !== undefined ? { scanLimit: limits.scanLimit } : {}),
    ...(limits.unparsedCount > 0 ? { parseLimit: MAX_PARSED_FILES } : {}),
    matchLimit: limits.matchLimit,
    failedFiles,
  };

  if (passes.every((p) => p.rawMatchCount === 0)) {
    const lines = [`No matches found for: ${request.queries.join(", ")}`];
    if (partialNote) lines.push(partialNote);
    const index = renderIndex(lines, maxBytes, 0);
    return {
      text: index.text,
      totalDefs: 0,
      totalRefs: 0,
      omittedBodies: 0,
      candidateFiles: 0,
      truncated: index.truncated || partialReason !== null,
      files: [],
      report,
    };
  }

  const counts = {
    totalDefs: sum(results.map((r) => r.defs.matched.length)),
    totalRefs: sum(results.map(refCountOf)),
    candidateFiles: new Set(passes.flatMap((p) => p.filePaths)).size,
  };
  const lines = results.flatMap((result, i) => [
    ...(i === 0 ? [] : [""]),
    ...renderQuery(result, request),
  ]);
  // An index that fills the budget must not hide what it is missing.
  const failureNotes = clampText(
    failedFiles
      .map((failure) => `\n\n[failed to inline ${failure.path}: ${formatFailure(failure)}]`)
      .join(""),
    Math.floor(maxBytes * MAX_NOTES_SHARE),
  );
  const notes = `${failureNotes}${partialNote ? `\n\n${partialNote}` : ""}`;
  // Keep every definition that fits. Body text and its omission notice share only the space left by the index.
  const index = renderIndex(lines, Math.max(0, maxBytes - utf8Bytes(notes)));
  const indexText = clampText(`${index.text}${notes}`, maxBytes);
  const bodies = await renderBodies(inlineFiles, format, maxBytes - utf8Bytes(indexText));
  return {
    text: `${indexText}${bodies.text}`,
    ...counts,
    omittedBodies: bodies.omitted,
    truncated: index.truncated || partialReason !== null || bodies.truncated,
    files: bodies.files.map((file) => ({ ...file, offset: indexText.length + file.offset })),
    report,
  };
}
