import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { throwIfAborted } from "./abort.ts";
import { outlineFile } from "./outline.ts";
import { isOutlineSupportedPath } from "./outline/languages.ts";
import { clampText } from "./text.ts";

const MAX_DIRECTORY_FILES = 60;
const MAX_SYMBOLS_PER_FILE = 6;

interface DirectoryOutline {
  readonly path: string;
  readonly fileCount: number;
  readonly rows: readonly string[];
}

export async function outlineDirectory(
  directory: string,
  displayPath: string,
  options: { readonly maxDepth?: number; readonly filter?: string; readonly signal?: AbortSignal },
): Promise<DirectoryOutline> {
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && isOutlineSupportedPath(entry.name))
    .map((entry) => entry.name)
    .sort();
  const rows: string[] = [];
  for (const name of files.slice(0, MAX_DIRECTORY_FILES)) {
    throwIfAborted(options.signal);
    try {
      const { entries } = await outlineFile(join(directory, name), {
        displayPath: name,
        maxDepth: options.maxDepth ?? 0,
        filter: options.filter,
      });
      if (options.filter && entries.length === 0) continue;
      const symbols = entries.slice(0, MAX_SYMBOLS_PER_FILE).map(
        (entry) => `${entry.qualifiedName} [L${entry.startLine}-L${entry.endLine}]`,
      );
      if (entries.length > symbols.length) symbols.push(`+${entries.length - symbols.length} more`);
      rows.push(`${name}  ${symbols.join(" · ") || "(no symbols)"}`);
    } catch (error) {
      rows.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (rows.length === 0) rows.push(options.filter ? "(no matching symbols)" : "(no supported files)");
  const skipped = files.length - MAX_DIRECTORY_FILES;
  if (skipped > 0) rows.push(`[... ${skipped} files not scanned; open a file or narrower directory]`);
  return { path: displayPath, fileCount: files.length, rows };
}

export function formatDirectoryOutline(outline: DirectoryOutline, maxChars = Infinity): string {
  const header = `${outline.path} · ${outline.fileCount} source file${outline.fileCount === 1 ? "" : "s"}`;
  const full = [header, ...outline.rows].join("\n");
  if (full.length <= maxChars) return full;

  const note = "[... directory outline truncated; open a file or narrower directory]";
  if (header.length + note.length + 1 > maxChars) return clampText(`${header}\n${note}`, maxChars);
  const lines = [header];
  let remaining = maxChars - header.length - note.length - 1;
  for (const row of outline.rows) {
    if (row.length + 1 > remaining) break;
    lines.push(row);
    remaining -= row.length + 1;
  }
  return [...lines, note].join("\n");
}
