/**
 * Per-line anchor hash, byte for byte the one of `@criogaid/pi-hashline-edit`: FNV-1a 32-bit over
 * `${line}\n${content}`, encoded in Crockford base32.
 *
 * The hash runs over UTF-16 code units; the content has no line terminator and keeps a leading BOM
 * and a lone CR. Each character encodes 5 bits, taken from the low end, and the first character taken
 * comes last. Check value: line 1, `é🙂`, length 4 gives `R2BJ`.
 */
export const HASH_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function fnv1a32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function toBase32(n: number, len: number): string {
  let encoded = "";
  for (let i = 0; i < len; i++) {
    encoded = HASH_ALPHABET[n & 31] + encoded;
    n >>>= 5;
  }
  return encoded;
}

/** The hash lengths `hashlineEdit.hashLen` accepts. */
export const HASH_LEN_MIN = 2;
export const HASH_LEN_MAX = 8;
export const DEFAULT_HASH_LEN = 4;

export function isHashLen(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= HASH_LEN_MIN &&
    value <= HASH_LEN_MAX
  );
}

export function computeLineHash(line: number, content: string, len = DEFAULT_HASH_LEN): string {
  return toBase32(fnv1a32(`${line}\n${content}`), len);
}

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
