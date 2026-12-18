import { existsSync } from "node:fs";
import { throwIfAborted } from "../abort.ts";
import { isNonTextReadError, readUtf8TextFile } from "../lines.ts";
import { getOutlineFingerprint, MAX_OUTLINE_DEPTH, outlineFile } from "../outline.ts";
import { readSourceSnapshot, sameFingerprint } from "../outline/cache.ts";
import { type CandidateFile, isMarkdownPath, type ParseSelection } from "./candidates.ts";
import { buildOperatorFlexPattern } from "./query.ts";
import { MAX_REF_SNIPPET_CHARS } from "./refs.ts";
import type { ScanPlan } from "./scan-plan.ts";
import { createLineMatcher, MAX_MATCHES_PER_FILE, matchLines } from "./scan.ts";

export interface SnapshotNeeds {
  /** References are reported, so scan hits must come from the same text as the outline. */
  readonly refs: boolean;
  /** Definition bodies are inlined, so parsed files keep their text. */
  readonly bodies: boolean;
}

/**
 * Brings the outline, text and scan hits of a pass's files to one snapshot per file, so spans, references and inlined
 * bodies agree even when files change while `locate` runs.
 */
export class SnapshotLoader {
  readonly #needs: SnapshotNeeds;
  readonly #hasOperatorQuery: boolean;
  readonly #matchesLine: (line: string) => boolean;
  readonly #signal: AbortSignal | undefined;
  #hitCap = false;

  constructor(
    queries: readonly string[],
    plan: ScanPlan,
    needs: SnapshotNeeds,
    signal: AbortSignal | undefined,
  ) {
    this.#needs = needs;
    this.#hasOperatorQuery = queries.some((q) => buildOperatorFlexPattern(q) !== null);
    this.#matchesLine = createLineMatcher(plan);
    this.#signal = signal;
  }

  /** Whether a rebuilt file reached the per-file match cap. */
  get hitCap(): boolean {
    return this.#hitCap;
  }

  /** Outline the selected files. Cached outlines come without text; `syncParsedHits` synchronizes their hits. */
  async parse({ files, mdOutlines }: ParseSelection): Promise<void> {
    const includeSource = this.#needs.refs || this.#needs.bodies;
    await Promise.all(
      files.map(async (file) => {
        throwIfAborted(this.#signal);
        try {
          const known = mdOutlines.get(file);
          file.outline =
            known && (!includeSource || known.source !== undefined)
              ? known
              : await outlineFile(file.absPath, {
                  displayPath: file.relPath,
                  maxDepth: MAX_OUTLINE_DEPTH,
                  includeSource,
                });
          if (file.outline.source !== undefined) this.#adoptText(file, file.outline.source);
        } catch (err) {
          // A file that disappeared or is not text has no hits. A parser failure keeps the scanned ones.
          if (!existsSync(file.absPath) || isNonTextReadError(err)) {
            this.drop(file);
          }
        }
      }),
    );
    throwIfAborted(this.#signal);
  }

  /** Read the file again and outline it again if it changed. Returns whether the outline changed. */
  async refresh(file: CandidateFile): Promise<boolean> {
    const outlined = getOutlineFingerprint(file.outline);
    const { source, fingerprint } = readSourceSnapshot(file.absPath, file.relPath);
    // Hits are rebuilt even for an unchanged file: another caller may have refreshed the cached outline after the scan.
    this.#adoptText(file, source);
    if (outlined && fingerprint && sameFingerprint(outlined, fingerprint)) {
      return false;
    }
    file.outline = await outlineFile(file.absPath, {
      source,
      displayPath: file.relPath,
      maxDepth: MAX_OUTLINE_DEPTH,
    });
    file.reoutlined = true;
    return true;
  }

  /** Synchronize the hits of parsed files whose outline came from the cache. Returns whether any outline changed. */
  async syncParsedHits(files: readonly CandidateFile[]): Promise<boolean> {
    let changed = false;
    for (const file of files) {
      if (file.synced || !file.outline) continue;
      try {
        if (await this.refresh(file)) changed = true;
      } catch {
        // The file is gone or no longer text.
        this.drop(file);
        changed = true;
      }
    }
    return changed;
  }

  /** Rebuild the hits of files that ripgrep matched without checking that the whole file is valid text. */
  syncUnparsedHits(files: readonly CandidateFile[]): void {
    for (const file of files) {
      throwIfAborted(this.#signal);
      if (file.synced) continue;
      try {
        this.#adoptText(file, readUtf8TextFile(file.absPath, file.relPath));
      } catch {
        // Binary files and invalid UTF-8 hold no references.
        this.drop(file);
      }
    }
  }

  /** Remove everything known about a file that can no longer be read. */
  drop(file: CandidateFile): void {
    file.outline = undefined;
    file.source = undefined;
    file.hits = [];
    file.synced = true;
  }

  #adoptText(file: CandidateFile, source: string): void {
    if (this.#needs.refs) {
      file.hits = matchLines(file.absPath, file.relPath, source, this.#matchesLine);
      file.synced = true;
      if (file.hits.length >= MAX_MATCHES_PER_FILE) this.#hitCap = true;
    }
    if (this.#shouldRetain(file, source)) file.source = source;
  }

  #shouldRetain(file: CandidateFile, source: string): boolean {
    if (this.#needs.bodies && file.outline) return true;
    // A long line can have both commented and live mentions. Mask the same snapshot that supplied its columns.
    if (
      this.#needs.refs &&
      file.outline &&
      file.hits.some((hit) => hit.text.length > MAX_REF_SNIPPET_CHARS)
    )
      return true;
    return (
      this.#hasOperatorQuery &&
      !isMarkdownPath(file.absPath) &&
      (/\boperator\b/.test(source) || /\\[\r\n]/.test(source))
    );
  }
}
