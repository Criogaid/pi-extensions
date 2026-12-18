import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CodeMapError, type ErrorCode } from "./errors.ts";
import { DEFAULT_HASH_LEN } from "./hash.ts";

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

/** A bare LF would consume a content-final CR when the fragment is split again. */
export function logicalSeparator(previous: string): string {
  return previous.endsWith("\r") ? "\r\n" : "\n";
}

export function joinLogicalLines(lines: readonly string[]): string {
  if (lines.length <= 1) return lines[0] ?? "";
  let out = lines[0];
  for (let i = 1; i < lines.length; i++) {
    out += logicalSeparator(lines[i - 1]) + lines[i];
  }
  return out;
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
      throw new CodeMapError(
        "INVALID_ARGUMENTS",
        `Invalid file URL "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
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

const NON_TEXT_READ_ERROR_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "PATH_NOT_FOUND",
  "UNSUPPORTED_TEXT",
  "UNSUPPORTED_ENCODING",
]);

/** Whether `err` indicates that a file could not be read as UTF-8 text (missing, binary NUL, or invalid UTF-8). */
export function isNonTextReadError(err: unknown): boolean {
  return err instanceof CodeMapError && NON_TEXT_READ_ERROR_CODES.has(err.code);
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
    // readFileSync throws Node system errors, which carry a string `code`.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new CodeMapError("PATH_NOT_FOUND", `File not found: ${displayPath}`);
    }
    if (code === "EISDIR") {
      throw new CodeMapError("NOT_REGULAR_FILE", `Path is a directory, not a file: ${displayPath}`);
    }
    throw new CodeMapError(
      "FILESYSTEM_ERROR",
      `Cannot read ${displayPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (buf.includes(0)) {
    throw new CodeMapError(
      "UNSUPPORTED_TEXT",
      `Binary file (contains NUL bytes) is not supported: ${displayPath}. Use native read or bash instead.`,
    );
  }
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    throw new CodeMapError("UNSUPPORTED_ENCODING", `File is not valid UTF-8: ${displayPath}`);
  }
}
