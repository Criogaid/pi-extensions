import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HASH_LEN, isHashLen } from "./hash.ts";

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export { DEFAULT_HASH_LEN };

/**
 * Split text into logical lines with the exact semantics of `@criogaid/pi-hashline-edit`:
 * CRLF boundaries normalize to LF, standalone CR stays in line content, and a trailing
 * newline terminates the last line rather than creating an extra empty line.
 */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  return (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
}

export function expandHomeDir(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return join(homedir(), p.slice(2));
  }
  return p;
}

/**
 * Resolve tool paths matching Pi / `@criogaid/pi-hashline-edit` syntax:
 * optional leading `@`, `file://` URLs with percent-escapes, `~` home paths,
 * and Windows shell drive prefixes (`/c/...`, `/mnt/c/...`, `/cygdrive/c/...`).
 * Preserves leading/trailing spaces in filenames without trimming.
 */
export function resolveToolPath(cwd: string, rawPath: string): string {
  let cleaned = rawPath;
  if (cleaned.startsWith("@")) {
    cleaned = cleaned.slice(1);
  }
  if (/^file:\/\//i.test(cleaned)) {
    try {
      return fileURLToPath(cleaned);
    } catch (err) {
      throw new Error(`Invalid file URL "${rawPath}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return expandHomeDir(cleaned);
  }
  if (process.platform === "win32") {
    const driveMatch = /^\/(?:(?:mnt|cygdrive)\/)?([a-zA-Z])(?:\/(.*))?$/.exec(cleaned);
    if (driveMatch) {
      return resolve(`${driveMatch[1].toUpperCase()}:/${driveMatch[2] ?? ""}`);
    }
  }
  return resolve(cwd, cleaned);
}

function readHashLenFromSettings(settingsPath: string): { present: boolean; hashLen?: number } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { present: false };
    }
    // Any explicit `hashlineEdit` key (even `null` or invalid) overrides global config and falls back to default.
    if (!Object.hasOwn(parsed, "hashlineEdit")) {
      return { present: false };
    }
    const cfg = (parsed as Record<string, unknown>).hashlineEdit;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      return { present: true };
    }
    const hl = (cfg as Record<string, unknown>).hashLen;
    if (isHashLen(hl)) {
      return { present: true, hashLen: hl };
    }
    return { present: true };
  } catch {
    return { present: false };
  }
}

/**
 * Resolve effective `hashlineEdit.hashLen` matching `@criogaid/pi-hashline-edit`:
 * project `<cwd>/.pi/settings.json` replaces global config as a whole (even when set to `null`);
 * otherwise uses `<PI_CODING_AGENT_DIR || ~/.pi/agent>/settings.json` (expanding leading `~`); defaults to 4.
 */
export function resolveEffectiveHashLen(cwd: string): number {
  const project = readHashLenFromSettings(join(cwd, ".pi", "settings.json"));
  if (project.present) {
    return project.hashLen ?? DEFAULT_HASH_LEN;
  }
  const envAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = envAgentDir ? expandHomeDir(envAgentDir) : join(homedir(), ".pi", "agent");
  const global = readHashLenFromSettings(join(agentDir, "settings.json"));
  if (global.present) {
    return global.hashLen ?? DEFAULT_HASH_LEN;
  }
  return DEFAULT_HASH_LEN;
}

const NON_TEXT_READ_ERROR_CODES = new Set(["ENOENT", "BINARY_FILE", "UNSUPPORTED_ENCODING"]);

function nonTextReadError(code: "ENOENT" | "BINARY_FILE" | "UNSUPPORTED_ENCODING", message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Whether `err` indicates that a file could not be read as UTF-8 text (missing, binary NUL, or invalid UTF-8). */
export function isNonTextReadError(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string" &&
    NON_TEXT_READ_ERROR_CODES.has(err.code)
  );
}

/**
 * Read a local file as strict UTF-8 (preserving leading UTF-8 BOM on line 1 for
 * Hashline parity) and rejecting NUL-containing binary files and invalid UTF-8 sequences.
 */
export function readUtf8TextFile(filePath: string, displayPath = filePath): string {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw nonTextReadError("ENOENT", `File not found: ${displayPath}`);
    }
    if (code === "EISDIR") {
      throw new Error(`Path is a directory, not a file: ${displayPath}`);
    }
    throw new Error(`Cannot read ${displayPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (buf.includes(0)) {
    throw nonTextReadError(
      "BINARY_FILE",
      `Binary file (contains NUL bytes) is not supported: ${displayPath}. Use native read or bash instead.`,
    );
  }
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    throw nonTextReadError("UNSUPPORTED_ENCODING", `UNSUPPORTED_ENCODING: File is not valid UTF-8: ${displayPath}`);
  }
}
