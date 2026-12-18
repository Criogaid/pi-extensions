import { randomBytes } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_SPILL_DIR = join(tmpdir(), "pi-shell-distill");

/** Dedicated plugin-owned filename prefix so pruning never touches non-plugin `.log` files in shared directories. */
const SPILL_NAMESPACE_PREFIX = "pi-sd-";
const SPILL_FILE_RE = /^pi-sd-[a-zA-Z0-9_-]+-[a-z0-9]+-[0-9a-f]{12}\.log$/;
const MAX_SPILL_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SPILL_FILES = 200;
const MAX_SPILL_TOTAL_BYTES = 50 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

const lastPrunedAtByDir = new Map<string, number>();

export interface PruneSpillOptions {
  readonly maxAgeMs?: number;
  readonly maxFiles?: number;
  readonly maxTotalBytes?: number;
  readonly nowMs?: number;
}

/** Verify a supplied backup path exists on disk as a readable regular file (never a directory or missing path). */
export function isReadableRegularFile(filePath: string): boolean {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_MAX_VERIFY_BYTES = 2 * 1024 * 1024;

/**
 * Verify that an existing regular file on disk actually contains `body` (bounded at `maxBytes`)
 * before referencing it as the raw backup for a lossy distillation.
 */
export function fileContainsBody(
  filePath: string,
  body: string,
  maxBytes = DEFAULT_MAX_VERIFY_BYTES,
): boolean {
  if (!isReadableRegularFile(filePath)) return false;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return false;
    const rawBuf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, rawBuf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return rawBuf.subarray(0, offset).toString("utf8").includes(body);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Prune expired and excess plugin-owned spill logs (`pi-sd-*.log`) in `spillDir`.
 * Never throws and never deletes unrelated `.log` files.
 */
export function pruneSpillDir(
  spillDir = DEFAULT_SPILL_DIR,
  options: PruneSpillOptions = {},
): number {
  const maxAgeMs = options.maxAgeMs ?? MAX_SPILL_AGE_MS;
  const maxFiles = options.maxFiles ?? MAX_SPILL_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_SPILL_TOTAL_BYTES;
  const now = options.nowMs ?? Date.now();
  let removed = 0;

  try {
    const entries = readdirSync(spillDir, { withFileTypes: true });
    const files: Array<{ fullPath: string; mtimeMs: number; size: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !SPILL_FILE_RE.test(entry.name)) continue;
      const fullPath = join(spillDir, entry.name);
      try {
        const st = statSync(fullPath);
        if (now - st.mtimeMs > maxAgeMs) {
          unlinkSync(fullPath);
          removed++;
        } else {
          files.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // Ignore files concurrently removed or unreadable.
      }
    }

    // Sort newest first; evict oldest beyond file-count or total-byte caps.
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let keptBytes = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (i < maxFiles && keptBytes + f.size <= maxTotalBytes) {
        keptBytes += f.size;
      } else {
        try {
          unlinkSync(f.fullPath);
          removed++;
        } catch {
          // Ignore unlink races.
        }
      }
    }
  } catch {
    // Directory may not exist or be unreadable.
  }
  return removed;
}

function maybePruneSpillDir(spillDir: string): void {
  const now = Date.now();
  const last = lastPrunedAtByDir.get(spillDir) ?? 0;
  if (now - last < PRUNE_INTERVAL_MS) return;
  lastPrunedAtByDir.set(spillDir, now);
  pruneSpillDir(spillDir, { nowMs: now });
}

/** Plan a unique spill file path without touching disk (for pre-commit notice-size checks). */
export function planSpillPath(prefix: string, spillDir = DEFAULT_SPILL_DIR): string {
  const id = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  const fullPath = join(spillDir, `${SPILL_NAMESPACE_PREFIX}${safePrefix}-${id}.log`);
  // Only convert backslashes to forward slashes on Windows where `\` is a path separator (POSIX allows literal `\` in directory names).
  return process.platform === "win32" ? fullPath.replace(/\\/g, "/") : fullPath;
}

/** Write `content` to a previously planned spill path (0700 dir / 0600 wx file on POSIX). Returns true on success. */
export function writePlannedSpill(
  plannedPath: string,
  content: string,
  spillDir?: string,
): boolean {
  // Refuse UTF-8 disk spill for strings with lone UTF-16 surrogates, which cannot round-trip through UTF-8 without U+FFFD loss.
  if (!content.isWellFormed()) return false;
  try {
    const dir = spillDir ?? dirname(plannedPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    maybePruneSpillDir(dir);
    writeFileSync(plannedPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Persist original pre-distillation output to a temp file (0700 dir / 0600 wx file on POSIX;
 * on Windows permissions inherit from the parent temp directory ACL) for lossless drill-down.
 * Returns a forward-slash path, or undefined if writing failed.
 */
export function spillRawOutput(
  prefix: string,
  content: string,
  spillDir = DEFAULT_SPILL_DIR,
): string | undefined {
  const planned = planSpillPath(prefix, spillDir);
  return writePlannedSpill(planned, content, spillDir) ? planned : undefined;
}

/**
 * Read at most `maxBytes` from a spill file without TOCTOU race: reads in bounded chunks
 * and aborts immediately if the file exceeds `maxBytes`.
 */
export function readBoundedSpillFile(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const chunk = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1));
    const parts: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes + 1 - total);
      const n = readSync(fd, chunk, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      parts.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(parts, total).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export interface StagedSpillRef {
  readonly path: string;
  readonly sectionIndex: number;
  readonly rawRef: string;
}

export interface SpillBatch {
  /** Planned forward-slash path of the shared spill file for this call. */
  readonly path: string;
  /** Preview the exact raw reference string for the next staged section without staging yet. */
  peekNextRef(): string;
  /** Reserve the shared path and next section index without writing to disk yet. */
  stage(content: string): StagedSpillRef;
  /** Flush all currently staged sections to the single per-call spill file. Returns true if persisted. */
  commit(): boolean;
  /** Discard any uncommitted staged sections (used when an outer budget/contract gate aborts delivery). */
  rollback(): void;
}

/**
 * Create a per-tool-call transactional spill batch so multiple embedded shell outputs inside one `codemode`
 * invocation (even across image block boundaries) share ONE `.log` file and NEVER write orphan files
 * when an outer budget or contract check declines delivery.
 */
export function createSpillBatch(prefix: string, spillDir = DEFAULT_SPILL_DIR): SpillBatch {
  const sharedPath = planSpillPath(prefix, spillDir);
  let committedCount = 0;
  let staged: Array<{ sectionIndex: number; content: string }> = [];

  const formatRef = (idx: number) => (idx > 1 ? `${sharedPath} (#${idx})` : sharedPath);

  return {
    path: sharedPath,
    peekNextRef(): string {
      return formatRef(committedCount + staged.length + 1);
    },
    stage(content: string): StagedSpillRef {
      const sectionIndex = committedCount + staged.length + 1;
      staged.push({ sectionIndex, content });
      return { path: sharedPath, sectionIndex, rawRef: formatRef(sectionIndex) };
    },
    commit(): boolean {
      if (staged.length === 0) return true;
      const chunk = staged
        .map((s) => `=== embedded shell #${s.sectionIndex} ===\n${s.content}\n`)
        .join("\n");
      // Enforce UTF-8 round-trip safety on both initial writes and subsequent appends.
      if (!chunk.isWellFormed()) {
        staged = [];
        return false;
      }
      if (committedCount === 0) {
        if (!writePlannedSpill(sharedPath, chunk, spillDir)) {
          staged = [];
          return false;
        }
      } else {
        try {
          appendFileSync(sharedPath, `\n${chunk}`, { encoding: "utf8" });
        } catch {
          staged = [];
          return false;
        }
      }
      committedCount += staged.length;
      staged = [];
      return true;
    },
    rollback(): void {
      staged = [];
    },
  };
}
