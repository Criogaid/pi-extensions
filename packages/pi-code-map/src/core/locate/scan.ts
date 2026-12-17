import { isAbsolute, relative } from "node:path";
import type { ScanPlan } from "./scan-plan.ts";

export interface RawMatch {
  readonly absPath: string;
  readonly relPath: string;
  readonly line: number;
  readonly text: string;
}

export function toDisplayPath(cwd: string, absPath: string): string {
  const rel = relative(cwd, absPath);
  const isOutside = rel === ".." || rel.startsWith("../") || rel.startsWith("..\\");
  if (rel && !isOutside && !isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return absPath.replace(/\\/g, "/");
}

export interface ScanRequest {
  readonly cwd: string;
  readonly targetPath: string;
  readonly plan: ScanPlan;
  readonly globs: readonly string[] | undefined;
  readonly noIgnore: boolean;
  readonly signal: AbortSignal | undefined;
}

export interface ScanResult {
  readonly matches: RawMatch[];
  /** The scanner reached a matching-line or match-event limit. */
  readonly hitCap: boolean;
  readonly fileLimit?: number;
}

/** Decodes scanned bytes; invalid UTF-8 throws. */
export const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Maximum file size searched by either scanner, including explicitly named files. */
export const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

/** Matching lines reported per file; ripgrep's `--max-count` uses the same value. */
export const MAX_MATCHES_PER_FILE = 200;

/** Detach a substring from a large parent V8 SlicedString so retained hits never pin megabyte file contents. */
function detachLineString(s: string): string {
  return s.length <= 12 ? s : Buffer.from(s, "utf8").toString("utf8");
}

export function createLineMatcher(plan: ScanPlan): (line: string) => boolean {
  const needles = plan.literals.map((q) => q.toLowerCase());
  const regexes = plan.regexes.map((r) => new RegExp(r, "iu"));
  return (line) => {
    const lower = line.toLowerCase();
    return needles.some((n) => lower.includes(n)) || regexes.some((re) => re.test(line));
  };
}

/** The first `MAX_MATCHES_PER_FILE` matching lines of a file's text. */
export function matchLines(
  absPath: string,
  relPath: string,
  text: string,
  matchesLine: (line: string) => boolean,
): RawMatch[] {
  const matches: RawMatch[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!matchesLine(line)) continue;
    matches.push({ absPath, relPath, line: i + 1, text: detachLineString(line) });
    if (matches.length >= MAX_MATCHES_PER_FILE) break;
  }
  return matches;
}
