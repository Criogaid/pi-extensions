import { statSync } from "node:fs";
import { resolve } from "node:path";
import { throwIfAborted } from "./abort.ts";
import { DEFAULT_HASH_LEN, resolveToolPath } from "./lines.ts";
import { groupByFile, MAX_PARSED_FILES, selectFilesToParse } from "./locate/candidates.ts";
import { collectDefs, exactNamesOf, type ExactNames, pickInlineDefs, type QueryDefs } from "./locate/definitions.ts";
import { type InlineDef, renderBodies } from "./locate/inline-bodies.ts";
import { RefFinder } from "./locate/refs.ts";
import { renderDefs, renderIndex, renderRefs, SCAN_FILE_LIMIT } from "./locate/render.ts";
import { buildScanPlan } from "./locate/scan-plan.ts";
import { MAX_SCAN_FILE_BYTES, toDisplayPath } from "./locate/scan.ts";
import { scanCandidates } from "./locate/scan-rg.ts";
import { SnapshotLoader } from "./locate/snapshots.ts";
import type { FilePlacement } from "./output-layout.ts";
import { clampText } from "./text.ts";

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
  readonly maxChars?: number;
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

const DEFAULT_MAX_REFS_PER_QUERY = 20;
const DEFAULT_MAX_CHARS = 24_000;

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
  readonly maxChars: number;
  readonly signal: AbortSignal | undefined;
}

function resolveRequest(options: LocateOptions): LocateRequest {
  // Trim ASCII whitespace only, so significant Unicode whitespace (U+00A0 in a Markdown title) survives.
  const queries = [
    ...new Set(options.queries.map((q) => q.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")).filter((q) => q.length > 0)),
  ];
  if (queries.length === 0) {
    throw new Error("locate requires at least one non-empty query.");
  }
  for (const [i, pattern] of options.glob?.entries() ?? []) {
    if (pattern.includes("\\")) {
      throw new Error(`glob[${i}] (${JSON.stringify(pattern)}) contains a backslash. Use / as the separator and a bracket class such as [[] for a literal bracket.`);
    }
  }
  const targetPath = options.path ? resolveToolPath(options.cwd, options.path) : resolve(options.cwd);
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
    maxChars: options.maxChars ?? DEFAULT_MAX_CHARS,
    signal: options.signal,
  };
}

interface QueryResult {
  readonly lines: readonly string[];
  readonly defCount: number;
  readonly refCount: number;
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
  /** Rendered notes about files that could not be read for inlining, by path. */
  readonly inlineErrors: ReadonlyMap<string, string>;
  readonly results: readonly QueryResult[];
}

/** Scan, parse and resolve `queries` once, with or without ignore rules. */
async function runPass(request: LocateRequest, queries: readonly string[], noIgnore: boolean): Promise<PassResult> {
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
  const inlineErrors = new Map<string, string>();
  for (let changed = readDefs; changed; ) {
    changed = false;
    const unread = new Set(
      defsByQuery.flatMap(pickInlineDefs).flatMap(({ file }) => (file.source === undefined ? [file] : [])),
    );
    for (const file of unread) {
      try {
        if (await loader.refresh(file)) changed = true;
      } catch (err) {
        inlineErrors.set(
          file.absPath,
          `[failed to inline ${file.relPath}: ${err instanceof Error ? err.message : String(err)}]`,
        );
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
    const lines = request.queries.length > 1 ? [`=== locate: ${query} ===`] : [];
    if (showDefs) lines.push(...renderDefs(defs));
    let refCount = 0;
    let hasCodeRefs = false;
    if (showRefs) {
      const finder = new RefFinder(query);
      const willRetryUnresolved = request.hasExplicitPath && !noIgnore && defCount === 0;
      const refs = await finder.rank(await finder.find(files, defs.matched), willRetryUnresolved);
      lines.push(...renderRefs(refs, request.maxRefsPerQuery));
      refCount = refs.hits.length;
      hasCodeRefs = refs.hasCodeRefs;
    }
    results.push({
      lines,
      defCount,
      refCount,
      hasCodeResults: hasCodeRefs || (showDefs && defCount > 0),
      // With `readDefs`, the loops above gave every file that still has an outline its text.
      inlineDefs: readDefs ? pickInlineDefs(defs).map((def) => ({ def, source: def.file.source! })) : [],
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
  if (!request.hasExplicitPath || unresolved.length === 0) return { passes: [first], results: first.results };

  const retry = await runPass(request, unresolved, true);
  const results = request.queries.map((query, i) => {
    const before = first.results[i];
    const retryIndex = unresolved.indexOf(query);
    if (retryIndex === -1) return before;
    const after = retry.results[retryIndex];
    const isBetter = after.hasCodeResults || (after.refCount > 0 && before.refCount === 0);
    return isBetter || first.rawMatchCount === 0 ? after : before;
  });
  return { passes: [first, retry], results };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Why the scan is incomplete, or null when it covered everything. */
function partialScanReason(passes: readonly PassResult[]): string | null {
  const unparsedCount = sum(passes.map((p) => p.unparsedCount));
  const fileLimit = passes.find((p) => p.fileLimit !== undefined)?.fileLimit;
  const reasons = [
    ...(unparsedCount > 0
      ? [`${unparsedCount} additional source file(s) not parsed past ${MAX_PARSED_FILES}-file cap`]
      : []),
    ...(passes.some((p) => p.hitCap) ? ["per-file/scan match cap reached"] : []),
    ...(fileLimit !== undefined ? [`${fileLimit}-file scan cap reached`] : []),
  ];
  return reasons.length > 0 ? reasons.join("; ") : null;
}

/**
 * Repo-scale structural symbol locator: runs one ripgrep candidate scan, parses candidate files
 * with cached Tree-sitter WASM outlines, separates exact/ranked definitions from references
 * grouped by enclosing symbol, and optionally inlines definition bodies in the same call.
 */
export async function locateSymbols(options: LocateOptions): Promise<LocateResult> {
  const { files: _files, ...result } = await locateSymbolsWithLayout(options);
  return result;
}

export async function locateSymbolsWithLayout(
  options: LocateOptions,
): Promise<LocateResult & { readonly files: readonly FilePlacement[] }> {
  throwIfAborted(options.signal);
  const request = resolveRequest(options);
  const { cwd, targetPath, maxChars } = request;
  const target = statSync(targetPath, { throwIfNoEntry: false });
  if (!target) throw new Error(`PATH_NOT_FOUND: ${options.path ?? targetPath}`);
  if (target.isFile() && target.size > MAX_SCAN_FILE_BYTES) {
    const message = `${toDisplayPath(cwd, targetPath)} (${target.size} bytes) was not searched (over ${SCAN_FILE_LIMIT}).`;
    return {
      text: clampText(message, maxChars),
      totalDefs: 0,
      totalRefs: 0,
      omittedBodies: 0,
      candidateFiles: 0,
      truncated: true,
      files: [],
    };
  }
  const { passes, results } = await resolveQueries(request);
  throwIfAborted(request.signal);
  const partialReason = partialScanReason(passes);
  const partialNote = partialReason
    ? `[... partial scan: ${partialReason}; narrow path/glob for complete results]`
    : "";

  if (passes.every((p) => p.rawMatchCount === 0)) {
    const lines = [`No matches found for: ${request.queries.join(", ")}`];
    if (partialNote) lines.push(partialNote);
    const index = renderIndex(lines, maxChars, 0);
    return {
      text: index.text,
      totalDefs: 0,
      totalRefs: 0,
      omittedBodies: 0,
      candidateFiles: 0,
      truncated: index.truncated || partialReason !== null,
      files: [],
    };
  }

  const counts = {
    totalDefs: sum(results.map((r) => r.defCount)),
    totalRefs: sum(results.map((r) => r.refCount)),
    candidateFiles: new Set(passes.flatMap((p) => p.filePaths)).size,
  };
  const lines = results.flatMap((r, i) => i === 0 ? r.lines : ["", ...r.lines]);
  for (const error of new Map(passes.flatMap((p) => [...p.inlineErrors])).values()) lines.push("", error);
  if (partialNote) lines.push("", partialNote);
  const index = renderIndex(lines, maxChars);
  const bodies = await renderBodies(
    results.flatMap((r) => r.inlineDefs),
    { anchors: request.anchors, hashLen: request.hashLen },
    maxChars - index.text.length,
  );
  return {
    text: `${index.text}${bodies.text}`,
    ...counts,
    omittedBodies: bodies.omitted,
    truncated: index.truncated || partialReason !== null || bodies.truncated,
    files: bodies.files.map((file) => ({ ...file, offset: index.text.length + file.offset })),
  };
}
