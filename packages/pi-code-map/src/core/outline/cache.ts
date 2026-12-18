import { statSync } from "node:fs";
import { readUtf8TextFile } from "../lines.ts";
import type { OutlineEntry } from "./types.ts";

export interface FileFingerprint {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface SourceSnapshot {
  readonly source: string;
  readonly fingerprint: FileFingerprint | null;
}

interface CachedFileOutline extends FileFingerprint {
  readonly language: string;
  readonly totalLines: number;
  readonly entries: readonly OutlineEntry[];
}

const OUTLINE_CACHE_MAX = 500;
const outlineCache = new Map<string, CachedFileOutline>();

export function statFingerprint(filePath: string): FileFingerprint | null {
  try {
    const st = statSync(filePath, { bigint: true });
    return { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
  } catch {
    return null;
  }
}

export function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Read a UTF-8 file with pre/post stat verification so callers only cache stable snapshots. */
export function readSourceSnapshot(filePath: string, displayPath = filePath): SourceSnapshot {
  const preStat = statFingerprint(filePath);
  const source = readUtf8TextFile(filePath, displayPath);
  const postStat = statFingerprint(filePath);
  const fingerprint = preStat && postStat && sameFingerprint(preStat, postStat) ? preStat : null;
  return { source, fingerprint };
}

export function getCachedOutline(
  filePath: string,
  current: FileFingerprint | null,
): CachedFileOutline | null {
  const hit = outlineCache.get(filePath);
  if (!hit) return null;
  if (current && sameFingerprint(hit, current)) {
    outlineCache.delete(filePath);
    outlineCache.set(filePath, hit);
    return hit;
  }
  outlineCache.delete(filePath);
  return null;
}

/** Detach a substring from a large parent V8 SlicedString so persistent cache entries never pin file-sized strings. */
function detachCacheString(s: string): string {
  return s.length <= 12 ? s : Buffer.from(s, "utf8").toString("utf8");
}

export function setCachedOutline(
  filePath: string,
  preStat: FileFingerprint | null,
  entry: Omit<CachedFileOutline, keyof FileFingerprint>,
): boolean {
  if (!preStat) return false;
  const postStat = statFingerprint(filePath);
  // Only cache if the file did not change while being read/parsed.
  if (!postStat || !sameFingerprint(preStat, postStat)) return false;
  if (outlineCache.size >= OUTLINE_CACHE_MAX) {
    const oldest = outlineCache.keys().next().value;
    if (oldest !== undefined) outlineCache.delete(oldest);
  }
  const detachedEntries: OutlineEntry[] = entry.entries.map((e) => ({
    ...e,
    name: detachCacheString(e.name),
    qualifiedName: detachCacheString(e.qualifiedName),
    signature: detachCacheString(e.signature),
  }));
  outlineCache.set(filePath, { ...preStat, ...entry, entries: detachedEntries });
  return true;
}
