import { computeLineHash, DEFAULT_HASH_LEN } from "../generated/line-hash.ts";

export const ROW_SEPARATOR = "§";
export const CR_DISPLAY_NOTE = " [␍ may be CR. Use raw anchors:true content for edits.]";

/** The `LINE#HASH` string Hashline's edit tools accept. */
export function formatAnchor(line: number, content: string, hashLen = DEFAULT_HASH_LEN): string {
  return `${line}#${computeLineHash(line, content, hashLen)}`;
}

/** Line content as displayed. A lone CR would otherwise look like a line break. */
export function formatLineContent(content: string): string {
  return content.includes("\r") ? content.replace(/\r/g, "␍") : content;
}

export function formatAnchoredLine(
  line: number,
  content: string,
  hashLen = DEFAULT_HASH_LEN,
): string {
  return `${formatAnchor(line, content, hashLen)}${ROW_SEPARATOR}${formatLineContent(content)}`;
}
