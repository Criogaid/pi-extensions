import type { Parser } from "web-tree-sitter";
import type { RestoredKeyword } from "./walk-context.ts";

/**
 * Return true iff `text[quoteIdx]` (`'`) is a C++14 numeric digit separator (`1'000`, `0xFF'FF`, `.5'2`),
 * NEVER a character literal after an identifier/keyword (`case'a':`, `u8'0'`, `return'x'`).
 */
export function isCppNumericDigitSep(text: string, quoteIdx: number): boolean {
  if (quoteIdx <= 0 || quoteIdx + 1 >= text.length || text[quoteIdx] !== "'") return false;
  const prev = text[quoteIdx - 1];
  const next = text[quoteIdx + 1];
  if (!/[0-9A-Fa-f]/.test(prev) || !/[0-9A-Fa-f]/.test(next)) return false;
  let k = quoteIdx - 1;
  while (k > 0 && /[0-9A-Za-z_$.']/.test(text[k - 1])) {
    // Allow hex digits (`0xAB.CD'EFp0`), decimal digits (`1.5'2`), and hex prefix (`0x.AB'CDp0`) immediately before `.`.
    if (text[k - 1] === ".") {
      const prevHex = k >= 2 && /[0-9A-Fa-f]/.test(text[k - 2]);
      const prevHexPrefix =
        k >= 3 && (text[k - 2] === "x" || text[k - 2] === "X") && text[k - 3] === "0";
      if (!prevHex && !prevHexPrefix) break;
    }
    k--;
  }
  if (!/[0-9]/.test(text[k])) return false;
  if (/[A-Fa-f]/.test(prev) || /[A-Fa-f]/.test(next)) {
    return text[k] === "0" && (text[k + 1] === "x" || text[k + 1] === "X");
  }
  return true;
}

/**
 * Normalize C++ spaced empty operator tokens (`operator[ ]`, `operator( )`, `operator new[ ]`,
 * `operator delete[ ]`, including intervening comments/newlines) into `[]` / `()` for Tree-sitter
 * while preserving exact line numbers and column offsets for all subsequent code tokens.
 */
export function normalizeCppSpacedOperators(source: string): string {
  if (!/\boperator\b/.test(source) && !/\\[\r\n]/.test(source)) return source;
  const n = source.length;
  let i = 0;
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const skipLineComment = (pos: number): number => {
    let end = pos + 2;
    while (end < n) {
      const nl = source.indexOf("\n", end);
      if (nl === -1) return n;
      const lineEnd = nl > 0 && source[nl - 1] === "\r" ? nl - 1 : nl;
      if (lineEnd > pos + 1 && source[lineEnd - 1] === "\\") {
        end = nl + 1;
        continue;
      }
      return nl + 1;
    }
    return end;
  };

  const skipWsAndComments = (pos: number): number => {
    let p = pos;
    while (p < n) {
      const c = source[p];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\v") {
        p++;
        continue;
      }
      if (
        c === "\\" &&
        (source[p + 1] === "\n" || (source[p + 1] === "\r" && source[p + 2] === "\n"))
      ) {
        p += source[p + 1] === "\r" ? 3 : 2;
        continue;
      }
      if (c === "/" && source[p + 1] === "/") {
        p = skipLineComment(p);
        continue;
      }
      if (c === "/" && source[p + 1] === "*") {
        const close = source.indexOf("*/", p + 2);
        p = close === -1 ? n : close + 2;
        continue;
      }
      break;
    }
    return p;
  };

  while (i < n) {
    const ch = source[i];
    const rawEnd = matchCppRawStringEnd(source, i);
    if (rawEnd !== -1) {
      i = rawEnd;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (ch === '"' || !isCppNumericDigitSep(source, i)) {
        let j = i + 1;
        while (j < n) {
          if (source[j] === "\\" && j + 1 < n) {
            j += 2;
            continue;
          }
          if (source[j] === ch) {
            j++;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    if (ch === "/" && source[i + 1] === "/") {
      i = skipLineComment(i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? n : close + 2;
      continue;
    }
    if (ch === "o" && (i === 0 || !/[A-Za-z0-9_$]/.test(source[i - 1]))) {
      let opEnd = -1;
      if (
        source.startsWith("operator", i) &&
        (i + 8 >= n || !/[A-Za-z0-9_$]/.test(source[i + 8]))
      ) {
        opEnd = i + 8;
      } else {
        // Reconstruct C++ Phase-2 backslash-newline spliced `operator` keyword (`operat\\\nor int();`)
        // onto the opening line while blanking its continuation suffix with spaces so later tokens keep exact columns.
        const targetKw = "operator";
        let k = i;
        let matched = 0;
        let hadSplice = false;
        let firstNlPos = -1;
        let firstNlText = "";
        while (matched < targetKw.length && k < n) {
          if (source[k] === targetKw[matched]) {
            k++;
            matched++;
          } else if (
            source[k] === "\\" &&
            (source[k + 1] === "\n" || (source[k + 1] === "\r" && source[k + 2] === "\n"))
          ) {
            hadSplice = true;
            const nlLen = source[k + 1] === "\r" ? 2 : 1;
            if (firstNlPos === -1) {
              firstNlPos = k;
              firstNlText = source.slice(k + 1, k + 1 + nlLen);
            }
            k += 1 + nlLen;
          } else {
            break;
          }
        }
        if (
          hadSplice &&
          matched === targetKw.length &&
          (k >= n || !/[A-Za-z0-9_$]/.test(source[k]))
        ) {
          let repl = "operator" + firstNlText;
          for (let p = firstNlPos + 1 + firstNlText.length; p < k; p++) {
            const sc = source[p];
            repl += sc === "\r" || sc === "\n" ? sc : " ";
          }
          edits.push({ start: i, end: k, replacement: repl });
          opEnd = k;
        }
      }
      if (opEnd !== -1) {
        let p = skipWsAndComments(opEnd);
        let isAlloc = false;
        if (source.startsWith("new", p) && (p + 3 >= n || !/[A-Za-z0-9_$]/.test(source[p + 3]))) {
          isAlloc = true;
          p = skipWsAndComments(p + 3);
        } else if (
          source.startsWith("delete", p) &&
          (p + 6 >= n || !/[A-Za-z0-9_$]/.test(source[p + 6]))
        ) {
          isAlloc = true;
          p = skipWsAndComments(p + 6);
        }
        const openCh = source[p];
        if (openCh === "[" || (!isAlloc && openCh === "(")) {
          const closeCh = openCh === "[" ? "]" : ")";
          const closePos = skipWsAndComments(p + 1);
          if (closePos < n && source[closePos] === closeCh && closePos > p + 1) {
            const span = source.slice(p, closePos + 1);
            const pair = `${openCh}${closeCh}`;
            if (!/[\r\n]/.test(span)) {
              edits.push({
                start: p,
                end: closePos + 1,
                replacement: pair + " ".repeat(span.length - 2),
              });
            } else {
              const firstNl = span.search(/[\r\n]/);
              const headLen = firstNl;
              let repl = pair + " ".repeat(Math.max(0, headLen - 2));
              for (let k = headLen; k < span.length; k++) {
                const sc = span[k];
                repl += sc === "\r" || sc === "\n" ? sc : " ";
              }
              edits.push({ start: p, end: closePos + 1, replacement: repl });
            }
            i = closePos + 1;
            continue;
          }
        } else if (!isAlloc && openCh && /[+\-*/%^&|=<>!~]/.test(openCh)) {
          // Reconstruct C++ Phase-2 backslash-newline spliced multi-character operators (`+\\\n=`, `<\\\n<`, `<\\\n=\\\n>`).
          const CPP_MULTI_CHAR_OPS = new Set([
            "<=>",
            "->*",
            "<<=",
            ">>=",
            "+=",
            "-=",
            "*=",
            "/=",
            "%=",
            "^=",
            "&=",
            "|=",
            "<<",
            ">>",
            "==",
            "!=",
            "<=",
            ">=",
            "&&",
            "||",
            "++",
            "--",
            "->",
          ]);
          const opChars: Array<{ ch: string; endPos: number; crossedSplice: boolean }> = [];
          let q = p;
          let crossedSplice = false;
          while (q < n && opChars.length < 3) {
            if (
              source[q] === "\\" &&
              (source[q + 1] === "\n" || (source[q + 1] === "\r" && source[q + 2] === "\n"))
            ) {
              crossedSplice = true;
              q += source[q + 1] === "\r" ? 3 : 2;
              continue;
            }
            if (/[+\-*/%^&|=<>!~]/.test(source[q])) {
              opChars.push({ ch: source[q], endPos: q + 1, crossedSplice });
              q++;
              continue;
            }
            break;
          }
          let bestLen = 0;
          for (let len = opChars.length; len >= 2; len--) {
            if (!opChars[len - 1].crossedSplice) continue;
            const tok = opChars
              .slice(0, len)
              .map((x) => x.ch)
              .join("");
            if (CPP_MULTI_CHAR_OPS.has(tok)) {
              bestLen = len;
              break;
            }
          }
          if (bestLen >= 2) {
            const endPos = opChars[bestLen - 1].endPos;
            const tok = opChars
              .slice(0, bestLen)
              .map((x) => x.ch)
              .join("");
            const span = source.slice(p, endPos);
            const firstNl = span.search(/[\r\n]/);
            const headLen = firstNl;
            let repl = tok + " ".repeat(Math.max(0, headLen - tok.length));
            for (let k = headLen; k < span.length; k++) {
              const sc = span[k];
              repl += sc === "\r" || sc === "\n" ? sc : " ";
            }
            edits.push({ start: p, end: endPos, replacement: repl });
            i = endPos;
            continue;
          }
        }
        i = opEnd;
        continue;
      }
    }
    i++;
  }

  if (edits.length === 0) return source;
  let out = "";
  let cursor = 0;
  for (const e of edits) {
    out += source.slice(cursor, e.start) + e.replacement;
    cursor = e.end;
  }
  out += source.slice(cursor);
  return out;
}

/**
 * Use the already-parsed Tree-sitter C++ AST (when `tree.rootNode.hasError`) to blank C++20 module
 * `export` keywords preceding declaration keywords (`export namespace util { ... }`, `export\nnamespace ...`)
 * as well as `export { ... }` export blocks outside strings, raw strings, char literals, and comments,
 * preserving 1-for-1 character offsets and recording `restoredExportStarts` so reparsed declarations
 * retain the original `export` line and signature.
 */
export function blankCpp20ModuleExportFromTree(
  tree: NonNullable<ReturnType<Parser["parse"]>>,
  source: string,
): { text: string; restoredExportStarts: ReadonlyMap<number, RestoredKeyword> } | null {
  if (!tree.rootNode.hasError || !/\bexport\b/.test(source)) {
    return null;
  }
  const tokens: Array<{
    readonly start: number;
    readonly end: number;
    readonly startLine: number;
    readonly startCol: number;
    readonly text: string;
  }> = [];
  const cursor = tree.walk();
  try {
    let done = false;
    while (!done) {
      const t = cursor.nodeType;
      const skipPreprocSubtree =
        t === "comment" ||
        t === "string_literal" ||
        t === "raw_string_literal" ||
        t === "char_literal" ||
        t === "system_lib_string" ||
        t === "preproc_def" ||
        t === "preproc_function_def" ||
        t === "preproc_include" ||
        t === "preproc_call" ||
        t === "preproc_directive" ||
        t === "#if" ||
        t === "#ifdef" ||
        t === "#ifndef" ||
        t === "#elif" ||
        t === "#else" ||
        t === "#endif";
      let skipPreprocHeaderChild = false;
      if (!skipPreprocSubtree) {
        const field = cursor.currentFieldName;
        if (field === "name" || field === "condition") {
          const parentType = cursor.currentNode.parent?.type;
          if (
            parentType === "preproc_ifdef" ||
            parentType === "preproc_if" ||
            parentType === "preproc_elif"
          ) {
            skipPreprocHeaderChild = true;
          }
        }
      }
      if (skipPreprocSubtree || skipPreprocHeaderChild) {
        // Skip entire literal/comment/preprocessor-header subtree.
      } else if (cursor.gotoFirstChild()) {
        continue;
      } else if (cursor.endIndex > cursor.startIndex) {
        const text = source.slice(cursor.startIndex, cursor.endIndex);
        // Skip whitespace-only leaf tokens (e.g. `\n` emitted by `tree-sitter-cpp` after `#if <cond>`).
        if (text.trim().length > 0) {
          const pos = cursor.startPosition;
          tokens.push({
            start: cursor.startIndex,
            end: cursor.endIndex,
            startLine: pos.row + 1,
            startCol: pos.column,
            text,
          });
        }
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) {
          done = true;
          break;
        }
      }
    }
  } finally {
    cursor.delete();
  }

  const edits: Array<readonly [number, number]> = [];
  const restoredExportStarts = new Map<number, RestoredKeyword>();
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (tokens[i].text !== "export") continue;
    const prev = i > 0 ? tokens[i - 1].text : "";
    if (i > 0 && prev !== ";" && prev !== "}" && prev !== "{") continue;
    const nextTok = tokens[i + 1];
    if (nextTok.text === "{") {
      // C++20 `export { ... }` block: find matching `}` and blank `export`, `{`, and `}` so enclosed declarations parse.
      let depth = 1;
      let closeIdx = -1;
      for (let j = i + 2; j < tokens.length; j++) {
        if (tokens[j].text === "{") depth++;
        else if (tokens[j].text === "}") {
          depth--;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx !== -1) {
        edits.push([tokens[i].start, tokens[i].end]);
        edits.push([nextTok.start, nextTok.end]);
        edits.push([tokens[closeIdx].start, tokens[closeIdx].end]);
      }
    } else if (
      nextTok.text !== "module" &&
      nextTok.text !== "import" &&
      (/^[A-Za-z_$]/.test(nextTok.text) || nextTok.text === "::" || nextTok.text.startsWith("["))
    ) {
      // C++20 `export <declaration>` (including user-defined return types like `export Widget make()`,
      // qualified types `export ::ns::Widget f()`, and attributes `export [[nodiscard]] ...`).
      edits.push([tokens[i].start, tokens[i].end]);
      restoredExportStarts.set(nextTok.start, {
        startIndex: tokens[i].start,
        startLine: tokens[i].startLine,
        startCol: tokens[i].startCol,
      });
    }
  }
  if (edits.length === 0) return null;
  edits.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [start, end] of edits) {
    if (start < pos) continue;
    out += source.slice(pos, start) + " ".repeat(end - start);
    pos = end;
  }
  out += source.slice(pos);
  return { text: out, restoredExportStarts };
}

/** End index of the C++ raw string literal (`R"delim(...)delim"`, `u8R"..."`, `LR"..."`) that begins at `i`, or -1. */
export function matchCppRawStringEnd(text: string, i: number): number {
  let rIdx = -1;
  if (text[i] === "R" && text[i + 1] === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
    rIdx = i;
  } else if (
    text[i] === "u" &&
    text[i + 1] === "8" &&
    text[i + 2] === "R" &&
    text[i + 3] === '"' &&
    (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))
  ) {
    rIdx = i + 2;
  } else if (
    (text[i] === "u" || text[i] === "U" || text[i] === "L") &&
    text[i + 1] === "R" &&
    text[i + 2] === '"' &&
    (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))
  ) {
    rIdx = i + 1;
  }
  if (rIdx === -1) return -1;
  const openParen = text.indexOf("(", rIdx + 2);
  if (openParen === -1) return -1;
  const delim = text.slice(rIdx + 2, openParen);
  if (/[\s\\()]/.test(delim)) return -1;
  const endMarker = `)${delim}"`;
  const closeIdx = text.indexOf(endMarker, openParen + 1);
  return closeIdx === -1 ? -1 : closeIdx + endMarker.length;
}

/**
 * Collect C/C++ `//` and `/* ... *\/` comment sub-ranges inside a `preproc_arg` macro body,
 * applying C/C++ Phase-2 backslash-newline splicing first (so `/\\\n/` joins into `//`) and
 * skipping C++ raw strings (`R"tag(...)tag"`) and normal string/char literals verbatim.
 */
export function collectPreprocArgCommentRanges(
  source: string,
  baseStart: number,
  baseEnd: number,
  allowRawStrings: boolean,
  outRanges: Array<readonly [number, number]>,
): void {
  // Phase-2 splice: collapse `\\\r?\n` sequences while tracking each logical char's exact source index.
  let logical = "";
  const origIdx: number[] = [];
  for (let p = baseStart; p < baseEnd; ) {
    if (source[p] === "\\") {
      if (p + 1 < baseEnd && source[p + 1] === "\n") {
        p += 2;
        continue;
      }
      if (p + 2 < baseEnd && source[p + 1] === "\r" && source[p + 2] === "\n") {
        p += 3;
        continue;
      }
    }
    logical += source[p];
    origIdx.push(p);
    p++;
  }

  const n = logical.length;
  let i = 0;
  while (i < n) {
    if (allowRawStrings) {
      const rawEnd = matchCppRawStringEnd(logical, i);
      if (rawEnd !== -1) {
        i = rawEnd;
        continue;
      }
    }
    const ch = logical[i];
    if (ch === '"' || ch === "'") {
      if (ch !== "'" || !isCppNumericDigitSep(logical, i)) {
        const q = ch;
        let j = i + 1;
        while (j < n) {
          if (logical[j] === "\\" && j + 1 < n) {
            j += 2;
            continue;
          }
          if (logical[j] === q) {
            j++;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    if (ch === "/" && i + 1 < n && logical[i + 1] === "/") {
      const nl = logical.indexOf("\n", i + 2);
      const end = nl === -1 ? n : nl;
      if (end > i) {
        outRanges.push([origIdx[i], origIdx[end - 1] + 1]);
      }
      i = end;
      continue;
    }
    if (ch === "/" && i + 1 < n && logical[i + 1] === "*") {
      const close = logical.indexOf("*/", i + 2);
      const end = close === -1 ? n : close + 2;
      if (end > i) {
        outRanges.push([origIdx[i], origIdx[end - 1] + 1]);
      }
      i = end;
      continue;
    }
    i++;
  }
}

/**
 * Apply C/C++ Phase-2 backslash-newline splicing (`\\\r?\n`) across `source` outside C++ raw string
 * literals (`R"delim(...)delim"`), returning the spliced logical text and an index map back to `source`.
 * Tracks comments (`//`, `/* ... *\/`) and ordinary string/char literals so `R"(` inside comments or
 * normal strings is never mistaken for a raw string opener.
 */
export function spliceCppPhase2(
  source: string,
  allowRawStrings: boolean,
): { logical: string; origIdx: number[] } {
  const n = source.length;
  let logical = "";
  const origIdx: number[] = [];
  let p = 0;

  // Peek the next logical character at or after `idx`, skipping any Phase-2 `\\\r?\n` splices.
  const nextLogicalAt = (idx: number): { ch: string; pos: number; after: number } | null => {
    let k = idx;
    while (k < n) {
      if (source[k] === "\\") {
        if (k + 1 < n && source[k + 1] === "\n") {
          k += 2;
          continue;
        }
        if (k + 2 < n && source[k + 1] === "\r" && source[k + 2] === "\n") {
          k += 3;
          continue;
        }
      }
      return { ch: source[k], pos: k, after: k + 1 };
    }
    return null;
  };

  let state: "code" | "line_comment" | "block_comment" | "string" | "char" = "code";
  while (p < n) {
    if (state === "code" && allowRawStrings) {
      const rawEnd = matchCppRawStringEnd(source, p);
      if (rawEnd !== -1) {
        for (let k = p; k < rawEnd; k++) {
          logical += source[k];
          origIdx.push(k);
        }
        p = rawEnd;
        continue;
      }
    }
    if (source[p] === "\\") {
      if (p + 1 < n && source[p + 1] === "\n") {
        p += 2;
        continue;
      }
      if (p + 2 < n && source[p + 1] === "\r" && source[p + 2] === "\n") {
        p += 3;
        continue;
      }
    }
    const ch = source[p];
    if (state === "code") {
      if (ch === "/") {
        const nxt = nextLogicalAt(p + 1);
        if (nxt && (nxt.ch === "/" || nxt.ch === "*")) {
          logical += ch + nxt.ch;
          origIdx.push(p, nxt.pos);
          p = nxt.after;
          state = nxt.ch === "/" ? "line_comment" : "block_comment";
          continue;
        }
      } else if (ch === '"') {
        state = "string";
      } else if (ch === "'" && !isCppNumericDigitSep(source, p)) {
        state = "char";
      }
      logical += ch;
      origIdx.push(p);
      p++;
      continue;
    }
    if (state === "line_comment") {
      logical += ch;
      origIdx.push(p);
      p++;
      if (ch === "\n") state = "code";
      continue;
    }
    if (state === "block_comment") {
      if (ch === "*") {
        const nxt = nextLogicalAt(p + 1);
        if (nxt && nxt.ch === "/") {
          logical += "*/";
          origIdx.push(p, nxt.pos);
          p = nxt.after;
          state = "code";
          continue;
        }
      }
      logical += ch;
      origIdx.push(p);
      p++;
      continue;
    }
    // `string` or `char` literal
    const quote = state === "string" ? '"' : "'";
    if (ch === "\\") {
      const nxt = nextLogicalAt(p + 1);
      if (nxt) {
        logical += ch + nxt.ch;
        origIdx.push(p, nxt.pos);
        p = nxt.after;
        continue;
      }
    } else if (ch === quote || ch === "\n") {
      state = "code";
    }
    logical += ch;
    origIdx.push(p);
    p++;
  }
  return { logical, origIdx };
}
