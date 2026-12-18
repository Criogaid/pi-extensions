import { ensureCaseFoldTables, foldCase } from "./case-fold.ts";
import { escapeRegex } from "./query.ts";

export function buildJsUnicodeEscapeScanRegex(ident: string): string | null {
  const hasPrivateHash = ident.startsWith("#");
  const body = hasPrivateHash ? ident.slice(1) : ident;
  if (!/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(body)) {
    return null;
  }
  const { equivByFold: caseEquiv } = ensureCaseFoldTables();
  const allChars = [...body];
  const chars = allChars.length > 128 ? allChars.slice(0, 64) : allChars;
  const parts: string[] = hasPrivateHash ? ["#"] : [];
  for (const ch of chars) {
    // biome-ignore lint/style/noNonNullAssertion: a character produced by string iteration is never empty.
    const origCp = ch.codePointAt(0)!;
    const foldedStr = foldCase(ch);
    // biome-ignore lint/style/noNonNullAssertion: case folding never maps a character to the empty string.
    const lowerCp = foldedStr.codePointAt(0)!;
    // biome-ignore lint/style/noNonNullAssertion: uppercasing never maps a character to the empty string.
    const upperCp = ch.toUpperCase().codePointAt(0)!;
    // Include the queried code point itself (e.g. titlecase `ǅ` U+01C5), its folded/upper variants,
    // and all Unicode simple case-folding equivalents (`K` U+212A for `k`, `ſ` U+017F for `s`, etc.).
    const extras = foldedStr.length === 1 ? (caseEquiv.get(foldedStr) ?? []) : [];
    const cps = [...new Set([origCp, lowerCp, upperCp, ...extras])];
    const bmpHex4: string[] = [];
    const bracedHex: string[] = [];
    const hex2: string[] = [];
    for (const cp of cps) {
      const hex = cp.toString(16);
      bracedHex.push(hex);
      if (cp <= 0xffff) bmpHex4.push(hex.padStart(4, "0"));
      if (cp <= 0xff) hex2.push(hex.padStart(2, "0"));
    }
    const uAlt =
      bmpHex4.length > 0
        ? `u(?:${bmpHex4.join("|")}|\\{0*(?:${bracedHex.join("|")})\\})`
        : `u\\{0*(?:${bracedHex.join("|")})\\}`;
    const escBody = hex2.length > 0 ? `(?:${uAlt}|x(?:${hex2.join("|")}))` : uAlt;
    parts.push(`(?:${escapeRegex(ch)}|\\\\${escBody})`);
  }
  return parts.join("");
}

/** Whether the text may spell identifiers with Unicode or hex escapes. */
export function hasJsEscape(text: string): boolean {
  return text.includes("\\u") || text.includes("\\x");
}

/**
 * Decode JS/TS identifier Unicode (`\uXXXX`, `\u{X+}`) and hex (`\xHH`) escape sequences in a single line
 * while preserving exact `[origStart, origEnd]` column offsets in the original line for each decoded UTF-16 unit.
 */
export function decodeJsUnicodeEscapesWithMap(line: string): {
  decoded: string;
  origStart: number[];
  origEnd: number[];
} {
  let decoded = "";
  const origStart: number[] = [];
  const origEnd: number[] = [];
  const n = line.length;
  let i = 0;
  while (i < n) {
    if (line[i] === "\\" && (line[i + 1] === "u" || line[i + 1] === "x")) {
      // Skip escaped backslashes (`\\u0061`, `\\x79`) where an odd count of `\` precedes the escape.
      let backslashes = 0;
      for (let b = i - 1; b >= 0 && line[b] === "\\"; b--) backslashes++;
      if (backslashes % 2 === 0) {
        let cp = -1;
        let end = -1;
        if (line[i + 1] === "x") {
          const hex = line.slice(i + 2, i + 4);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            cp = Number.parseInt(hex, 16);
            end = i + 4;
          }
        } else if (line[i + 2] === "{") {
          const close = line.indexOf("}", i + 3);
          if (close > i + 3) {
            const hex = line.slice(i + 3, close);
            if (/^[0-9a-fA-F]+$/.test(hex)) {
              const val = Number.parseInt(hex, 16);
              if (val <= 0x10ffff) {
                cp = val;
                end = close + 1;
              }
            }
          }
        } else {
          const hex = line.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            cp = Number.parseInt(hex, 16);
            end = i + 6;
          }
        }
        if (cp !== -1 && end !== -1) {
          const s = String.fromCodePoint(cp);
          decoded += s;
          for (let u = 0; u < s.length; u++) {
            origStart.push(i);
            origEnd.push(end);
          }
          i = end;
          continue;
        }
      }
    }
    decoded += line[i];
    origStart.push(i);
    origEnd.push(i + 1);
    i++;
  }
  return { decoded, origStart, origEnd };
}
