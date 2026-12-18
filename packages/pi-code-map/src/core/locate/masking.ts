import { isCppNumericDigitSep, matchCppRawStringEnd } from "../outline/cpp-source.ts";

export function isCommentOnlyLine(line: string): boolean {
  let t = line.trimStart();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("# ")) return true;
  // A leading block comment (`/* lead */ code...`) is ONLY comment-only when no code follows the closing `*/`.
  while (t.startsWith("/*")) {
    const close = t.indexOf("*/", 2);
    if (close === -1) return true;
    t = t.slice(close + 2).trimStart();
    if (t.length === 0 || t.startsWith("//")) return true;
  }
  return false;
}

/**
 * Mask lexical `/* ... *\/` block comments (and optionally `// ...` line comments) with spaces preserving
 * exact UTF-16 character offsets, while ignoring delimiters inside string/char/C++ raw-string literals.
 */
export function maskLexicalComments(text: string, maskLineComments: boolean): string {
  if (!text.includes("/*") && (!maskLineComments || !text.includes("//"))) {
    return text;
  }
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    const rawEnd = matchCppRawStringEnd(text, i);
    if (rawEnd !== -1) {
      out += text.slice(i, rawEnd);
      i = rawEnd;
      continue;
    }
    // Skip triple-quoted Python/Kotlin/Java string literals so `#`/`/*`/`//` inside them are preserved verbatim.
    if (
      (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') ||
      (ch === "'" && text[i + 1] === "'" && text[i + 2] === "'")
    ) {
      const delim = ch + ch + ch;
      let j = i + 3;
      while (j < n) {
        if (text[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (text.startsWith(delim, j)) {
          j += 3;
          break;
        }
        j++;
      }
      out += text.slice(i, j);
      i = j;
      continue;
    }
    // Skip normal string, template, and char literals verbatim so `"/*"` ... `"*/"` never masks intervening code,
    // while ignoring C++14 numeric digit separators (`1'000`, `0xFF'FF`) and still recognizing `case'a':` / `u8'0'`.
    if (ch === '"' || ch === "'" || ch === "`") {
      if (ch !== "'" || !isCppNumericDigitSep(text, i)) {
        const q = ch;
        let j = i + 1;
        while (j < n) {
          if (text[j] === "\\" && j + 1 < n) {
            j += 2;
            continue;
          }
          if (q !== "`" && (text[j] === "\n" || text[j] === "\r")) {
            break;
          }
          if (text[j] === q) {
            j++;
            break;
          }
          j++;
        }
        out += text.slice(i, j);
        i = j;
        continue;
      }
    }
    if (ch === "/" && text[i + 1] === "/") {
      // Honor C++ Phase-2 backslash-newline splices continuing `//` comments onto subsequent physical lines.
      let end = i + 2;
      while (end < n) {
        const nlIdx = text.indexOf("\n", end);
        if (nlIdx === -1) {
          end = n;
          break;
        }
        const lineEnd = nlIdx > 0 && text[nlIdx - 1] === "\r" ? nlIdx - 1 : nlIdx;
        if (text[lineEnd - 1] === "\\") {
          end = nlIdx + 1;
          continue;
        }
        end = nlIdx;
        break;
      }
      if (maskLineComments) {
        for (let k = i; k < end; k++) {
          const c = text[k];
          out += c === "\r" || c === "\n" ? c : " ";
        }
      } else {
        out += text.slice(i, end);
      }
      i = end;
      continue;
    }
    // Lexical block comment: replace every non-newline character with a space to preserve column offsets.
    if (ch === "/" && text[i + 1] === "*") {
      const closeIdx = text.indexOf("*/", i + 2);
      const end = closeIdx === -1 ? n : closeIdx + 2;
      for (let k = i; k < end; k++) {
        const c = text[k];
        out += c === "\r" || c === "\n" ? c : " ";
      }
      i = end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function maskLexicalBlockComments(text: string): string {
  return maskLexicalComments(text, false);
}

/**
 * Replace balanced C++ template argument lists (`<...>`, arbitrarily nested) immediately preceding `::`
 * with same-length spaces in strictly O(N) time (preserving newlines and exact 1-to-1 UTF-16 column offsets).
 * Skips string/char literals and tracks `(...)` / `[...]` delimiters so comparisons like `Box<(3 > 2)>::make()`
 * stay intact inside `<...>` and unmatched `<` characters never trigger quadratic rescanning.
 */
export function stripCppBalancedTemplateArgs(text: string): string {
  if (!text.includes("<") || !text.includes("::")) return text;
  const n = text.length;
  const blankRanges: Array<readonly [number, number]> = [];
  const stack: Array<{ ch: "<" | "(" | "[" | "{"; pos: number }> = [];
  let angleDepth = 0;
  let braceDepth = 0;
  let i = 0;

  while (i < n) {
    const rawEnd = matchCppRawStringEnd(text, i);
    if (rawEnd !== -1) {
      i = rawEnd;
      continue;
    }
    const c = text[i];
    if (c === '"' || c === "'") {
      // Skip C++ string/char literals (ignoring C++14 numeric digit separators like `1'000`).
      const prev = i > 0 ? text[i - 1] : "";
      const next = i + 1 < n ? text[i + 1] : "";
      if (c === "'" && /[0-9A-Za-f]/.test(prev) && /[0-9A-Za-f]/.test(next)) {
        i++;
        continue;
      }
      const q = c;
      i++;
      while (i < n) {
        if (text[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (text[i] === q || text[i] === "\n") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === ";") {
      // Semicolons inside a lambda/block body within a template argument (`Box<([]{ return 1; })()>::make()`)
      // do not terminate the enclosing template argument list.
      if (braceDepth === 0) {
        stack.length = 0;
        angleDepth = 0;
      }
      i++;
      continue;
    }
    if (c === "{") {
      if (angleDepth > 0) {
        // Track braced initializers and lambda bodies inside template arguments (`Box<int{}>`, `Box<([]{ return 1; })()>`).
        stack.push({ ch: "{", pos: i });
        braceDepth++;
      } else {
        stack.length = 0;
      }
      i++;
      continue;
    }
    if (c === "}") {
      if (angleDepth > 0) {
        let matched = false;
        for (let k = stack.length - 1; k >= 0; k--) {
          if (stack[k].ch === "{") {
            for (let d = k; d < stack.length; d++) {
              if (stack[d].ch === "<") angleDepth--;
              else if (stack[d].ch === "{") braceDepth--;
            }
            stack.length = k;
            matched = true;
            break;
          }
        }
        if (!matched) {
          stack.length = 0;
          angleDepth = 0;
          braceDepth = 0;
        }
      } else {
        stack.length = 0;
      }
      i++;
      continue;
    }
    if (c === "(" || c === "[") {
      stack.push({ ch: c, pos: i });
      i++;
      continue;
    }
    if (c === ")" || c === "]") {
      const target = c === ")" ? "(" : "[";
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].ch === target) {
          for (let d = k; d < stack.length; d++) {
            if (stack[d].ch === "<") angleDepth--;
            else if (stack[d].ch === "{") braceDepth--;
          }
          stack.length = k;
          break;
        }
      }
      i++;
      continue;
    }
    if (c === "<") {
      stack.push({ ch: "<", pos: i });
      angleDepth++;
      i++;
      continue;
    }
    if (c === ">" && stack.length > 0 && stack[stack.length - 1].ch === "<") {
      const open = stack.pop()!;
      angleDepth--;
      let k = i + 1;
      while (k < n && (text[k] === " " || text[k] === "\t" || text[k] === "\n" || text[k] === "\r"))
        k++;
      if (text[k] === ":" && text[k + 1] === ":") {
        // Do not mistake a spaced relational comparison `(a < b > ::foo)` (whitespace on all four sides
        // of `<` and `>`) for a template argument list.
        const isWs = (ch: string | undefined) =>
          ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
        const spacedComparison =
          isWs(text[open.pos - 1]) &&
          isWs(text[open.pos + 1]) &&
          isWs(text[i - 1]) &&
          isWs(text[i + 1]);
        if (!spacedComparison) {
          // Drop any inner sub-ranges contained inside this wider `[open.pos, i + 1)` range so blanking stays O(N).
          while (blankRanges.length > 0 && blankRanges[blankRanges.length - 1][0] >= open.pos) {
            blankRanges.pop();
          }
          blankRanges.push([open.pos, i + 1]);
        }
      }
      i++;
      continue;
    }
    i++;
  }

  if (blankRanges.length === 0) return text;
  const chars = text.split("");
  for (const [start, end] of blankRanges) {
    for (let p = start; p < end; p++) {
      if (chars[p] !== "\n" && chars[p] !== "\r") chars[p] = " ";
    }
  }
  return chars.join("");
}
