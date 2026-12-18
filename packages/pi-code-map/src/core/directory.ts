import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { throwIfAborted } from "./abort.ts";
import { CodeMapError, type Failure, failureOf, formatFailure } from "./errors.ts";
import { resolveToolPath } from "./lines.ts";
import { outlineFile } from "./outline.ts";
import { isOutlineSupportedPath } from "./outline/languages.ts";
import type { OutlineEntry } from "./outline/types.ts";
import { clampText, utf8Bytes } from "./text.ts";

const MAX_DIRECTORY_FILES = 60;
const MAX_SYMBOLS_PER_FILE = 6;

interface DirectoryFileBase {
  readonly name: string;
  /** Path that tools resolve to this file. */
  readonly path: string;
}

interface OutlinedDirectoryFile extends DirectoryFileBase {
  readonly entries: readonly OutlineEntry[];
  /** Symbols past the per-file limit. */
  readonly omittedSymbols: number;
}

interface FailedDirectoryFile extends DirectoryFileBase {
  readonly failure: Failure;
}

export type DirectoryFile = OutlinedDirectoryFile | FailedDirectoryFile;

export interface DirectoryOutline {
  readonly path: string;
  readonly fileCount: number;
  /** Scanned files in name order. With a filter, only those that match or failed. */
  readonly files: readonly DirectoryFile[];
  /** Files past the per-directory limit. */
  readonly unscannedFiles: number;
  readonly filter?: string;
}

/** `name` below the requested directory, spelled like the request where that still resolves to the file. */
function filePathIn(directory: string, displayPath: string, name: string, cwd: string): string {
  const absolute = join(directory, name);
  const candidate = `${displayPath}${/[\\/]$/.test(displayPath) ? "" : "/"}${name}`;
  try {
    if (resolveToolPath(cwd, candidate) === absolute) return candidate;
  } catch {
    // A file name can hold characters that are invalid in the requested file URL.
  }
  return process.platform === "win32" ? absolute.replace(/\\/g, "/") : absolute;
}

async function listSourceFiles(directory: string, displayPath: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && isOutlineSupportedPath(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    throw new CodeMapError(
      "FILESYSTEM_ERROR",
      `Cannot list ${displayPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function outlineDirectory(
  directory: string,
  displayPath: string,
  options: {
    /** Base of a relative `displayPath`. */
    readonly cwd?: string;
    readonly maxDepth?: number;
    readonly filter?: string;
    readonly signal?: AbortSignal;
  },
): Promise<DirectoryOutline> {
  const cwd = options.cwd ?? process.cwd();
  const names = await listSourceFiles(directory, displayPath);
  const files: DirectoryFile[] = [];
  for (const name of names.slice(0, MAX_DIRECTORY_FILES)) {
    throwIfAborted(options.signal);
    const path = filePathIn(directory, displayPath, name, cwd);
    try {
      const { entries } = await outlineFile(join(directory, name), {
        displayPath: path,
        maxDepth: options.maxDepth ?? 0,
        filter: options.filter,
      });
      if (options.filter && entries.length === 0) continue;
      files.push({
        name,
        path,
        entries: entries.slice(0, MAX_SYMBOLS_PER_FILE),
        omittedSymbols: Math.max(0, entries.length - MAX_SYMBOLS_PER_FILE),
      });
    } catch (err) {
      files.push({ name, path, failure: failureOf(err) });
    }
  }
  return {
    path: displayPath,
    fileCount: names.length,
    files,
    unscannedFiles: Math.max(0, names.length - MAX_DIRECTORY_FILES),
    ...(options.filter ? { filter: options.filter } : {}),
  };
}

function formatFileRow(file: DirectoryFile): string {
  if ("failure" in file) return `${file.name}: ${formatFailure(file.failure)}`;
  const symbols = file.entries.map(
    (entry) => `${entry.qualifiedName} [L${entry.startLine}-L${entry.endLine}]`,
  );
  if (file.omittedSymbols > 0) symbols.push(`+${file.omittedSymbols} more`);
  return `${file.name}  ${symbols.join(" · ") || "(no symbols)"}`;
}

const NEXT_STEP = "open a file or narrower directory]";

/** The directory outline in at most `maxBytes` UTF-8 bytes. */
export function formatDirectoryOutline(outline: DirectoryOutline, maxBytes = Infinity): string {
  const { files, unscannedFiles } = outline;
  const header = `${outline.path} · ${outline.fileCount} source file${outline.fileCount === 1 ? "" : "s"}`;
  const rows = files.map(formatFileRow);
  if (rows.length === 0)
    rows.push(outline.filter ? "(no matching symbols)" : "(no supported files)");
  const unscanned = unscannedFiles > 0 ? `${unscannedFiles} files not scanned` : "";
  const full = [header, ...rows, ...(unscanned ? [`[... ${unscanned}; ${NEXT_STEP}`] : [])].join(
    "\n",
  );
  if (utf8Bytes(full) <= maxBytes) return full;

  const cutNote = (hiddenFiles: number) =>
    `[... directory outline truncated: ${hiddenFiles} scanned files not shown${unscanned ? `, ${unscanned}` : ""}; ${NEXT_STEP}`;
  // The count only shrinks from here, so the final note fits where this one does.
  const reserved = utf8Bytes(cutNote(files.length)) + 1;
  const lines = [clampText(header, Math.max(0, maxBytes - reserved))];
  let remaining = maxBytes - reserved - utf8Bytes(lines[0]);
  let shownFiles = 0;
  for (const row of rows) {
    const rowBytes = utf8Bytes(row) + 1;
    if (rowBytes > remaining) break;
    lines.push(row);
    remaining -= rowBytes;
    shownFiles++;
  }
  return clampText(
    [...lines, cutNote(Math.max(0, files.length - shownFiles))].join("\n"),
    maxBytes,
  );
}
