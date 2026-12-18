import type { RestoredKeyword } from "./walk-context.ts";

interface RustExternNormalizeResult {
  readonly text: string;
  readonly restoredSafeStarts: ReadonlyMap<number, RestoredKeyword>;
}

/**
 * Blank Rust 2024 `unsafe` before `extern ["ABI"] { ... }` (and `safe` on foreign items inside it)
 * with same-length spaces for the bundled Rust Tree-sitter grammar while keeping every line/column exact,
 * and record original `safe` spans so items without a preceding `pub` retain their full span and modifier.
 */
export function normalizeRust2024Extern(source: string): RustExternNormalizeResult {
  const restoredSafeStarts = new Map<number, RestoredKeyword>();
  if (!/\bunsafe\b/.test(source) || !/\bextern\b/.test(source)) {
    return { text: source, restoredSafeStarts };
  }
  const n = source.length;
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  let curLine = 1;
  let curLineStart = 0;
  let lineScanPos = 0;
  const lineColAt = (pos: number): { startLine: number; startCol: number } => {
    while (lineScanPos < pos) {
      if (source.charCodeAt(lineScanPos) === 10) {
        curLine++;
        curLineStart = lineScanPos + 1;
      }
      lineScanPos++;
    }
    return { startLine: curLine, startCol: pos - curLineStart };
  };

  const skipWsAndComments = (pos: number): number => {
    let p = pos;
    while (p < n) {
      const c = source[p];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        p++;
        continue;
      }
      if (c === "/" && source[p + 1] === "/") {
        const nl = source.indexOf("\n", p + 2);
        p = nl === -1 ? n : nl + 1;
        continue;
      }
      if (c === "/" && source[p + 1] === "*") {
        let depth = 1;
        p += 2;
        while (p < n && depth > 0) {
          if (source[p] === "/" && source[p + 1] === "*") {
            depth++;
            p += 2;
          } else if (source[p] === "*" && source[p + 1] === "/") {
            depth--;
            p += 2;
          } else {
            p++;
          }
        }
        continue;
      }
      break;
    }
    return p;
  };

  const skipStringOrRaw = (pos: number): number => {
    const c = source[pos];
    if (c === '"') {
      let j = pos + 1;
      while (j < n) {
        if (source[j] === "\\" && j + 1 < n) j += 2;
        else if (source[j] === '"') return j + 1;
        else j++;
      }
      return n;
    }
    // Rust raw strings: `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`.
    let rPos = -1;
    if (c === "r" && (pos === 0 || !/[A-Za-z0-9_]/.test(source[pos - 1]))) rPos = pos;
    else if (
      (c === "b" || c === "c") &&
      source[pos + 1] === "r" &&
      (pos === 0 || !/[A-Za-z0-9_]/.test(source[pos - 1]))
    ) {
      rPos = pos + 1;
    }
    if (rPos !== -1) {
      let h = rPos + 1;
      while (h < n && source[h] === "#") h++;
      if (source[h] === '"') {
        const close = `"${"#".repeat(h - (rPos + 1))}`;
        const end = source.indexOf(close, h + 1);
        return end === -1 ? n : end + close.length;
      }
    }
    return -1;
  };

  const skipRustCharLiteral = (pos: number): number => {
    if (source[pos] !== "'" || pos + 1 >= n) return -1;
    if (source[pos + 1] === "\\") {
      let j = pos + 2;
      while (j < n && j < pos + 16 && source[j] !== "\n" && source[j] !== "\r") {
        if (source[j] === "'") return j + 1;
        j++;
      }
      return -1;
    }
    // biome-ignore lint/style/noNonNullAssertion: the caller checked that pos + 1 is inside source.
    const cp = source.codePointAt(pos + 1)!;
    const cpLen = cp > 0xffff ? 2 : 1;
    if (pos + 1 + cpLen < n && source[pos + 1 + cpLen] === "'") {
      return pos + 2 + cpLen;
    }
    return -1;
  };

  let i = 0;
  let externBraceDepth = 0;
  let inExternBlock = false;
  while (i < n) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i = skipWsAndComments(i);
      continue;
    }
    if (ch === "'") {
      const charEnd = skipRustCharLiteral(i);
      if (charEnd !== -1) {
        i = charEnd;
        continue;
      }
    }
    const strEnd = skipStringOrRaw(i);
    if (strEnd !== -1) {
      i = strEnd;
      continue;
    }
    if (inExternBlock) {
      if (ch === "{") {
        externBraceDepth++;
        i++;
        continue;
      }
      if (ch === "}") {
        externBraceDepth--;
        if (externBraceDepth <= 0) inExternBlock = false;
        i++;
        continue;
      }
      if (
        externBraceDepth === 1 &&
        ch === "s" &&
        source.startsWith("safe", i) &&
        (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])) &&
        (i + 4 >= n || !/[A-Za-z0-9_]/.test(source[i + 4]))
      ) {
        const afterSafe = skipWsAndComments(i + 4);
        if (
          (source.startsWith("fn", afterSafe) &&
            !/[A-Za-z0-9_]/.test(source[afterSafe + 2] ?? "")) ||
          (source.startsWith("static", afterSafe) &&
            !/[A-Za-z0-9_]/.test(source[afterSafe + 6] ?? ""))
        ) {
          edits.push({ start: i, end: i + 4, replacement: "    " });
          const lc = lineColAt(i);
          restoredSafeStarts.set(afterSafe, {
            startIndex: i,
            startLine: lc.startLine,
            startCol: lc.startCol,
          });
          i += 4;
          continue;
        }
      }
    }
    if (
      !inExternBlock &&
      ch === "u" &&
      source.startsWith("unsafe", i) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])) &&
      (i + 6 >= n || !/[A-Za-z0-9_]/.test(source[i + 6]))
    ) {
      const p1 = skipWsAndComments(i + 6);
      if (source.startsWith("extern", p1) && !/[A-Za-z0-9_]/.test(source[p1 + 6] ?? "")) {
        let p2 = skipWsAndComments(p1 + 6);
        const abiEnd = skipStringOrRaw(p2);
        if (abiEnd !== -1) p2 = skipWsAndComments(abiEnd);
        if (source[p2] === "{") {
          edits.push({ start: i, end: i + 6, replacement: "      " });
          inExternBlock = true;
          externBraceDepth = 1;
          i = p2 + 1;
          continue;
        }
      }
      i += 6;
      continue;
    }
    i++;
  }

  if (edits.length === 0) return { text: source, restoredSafeStarts };
  let out = "";
  let cursor = 0;
  for (const e of edits) {
    out += source.slice(cursor, e.start) + e.replacement;
    cursor = e.end;
  }
  out += source.slice(cursor);
  return { text: out, restoredSafeStarts };
}
