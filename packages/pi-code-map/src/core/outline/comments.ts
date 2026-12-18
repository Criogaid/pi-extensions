import { Parser } from "web-tree-sitter";
import { collectPreprocArgCommentRanges, spliceCppPhase2 } from "./cpp-source.ts";
import { EXT_TO_KEY, getLanguageByWasm, LANG_SPECS, normalizeOutlineExt } from "./languages.ts";

/**
 * Mask all AST comment nodes in `source` using the real Tree-sitter grammar for `filePath`
 * (covering `LANG_SPECS` plus `.pyi` Python stubs; replacing non-newline comment chars with spaces
 * to preserve exact line numbers and column offsets). Returns `null` when no supported Tree-sitter
 * grammar applies.
 */
export async function maskAstComments(filePath: string, source: string): Promise<string | null> {
  const rawExt = normalizeOutlineExt(filePath);
  const key = rawExt === ".pyi" ? "py" : EXT_TO_KEY[rawExt];
  if (!key) return null;
  const wasm = LANG_SPECS[key].wasm;
  const isCOrCpp = key === "c" || key === "cpp";
  const spliced =
    isCOrCpp && (source.includes("\\\n") || source.includes("\\\r\n"))
      ? spliceCppPhase2(source, key === "cpp")
      : null;
  const parseText = spliced ? spliced.logical : source;
  const lang = await getLanguageByWasm(wasm);
  const parser = new Parser();
  const logicalRanges: Array<readonly [number, number]> = [];
  try {
    parser.setLanguage(lang);
    const tree = parser.parse(parseText);
    if (!tree) throw new Error(`Tree-sitter failed to parse ${key}.`);
    try {
      const cursor = tree.walk();
      try {
        let reachedRoot = false;
        while (!reachedRoot) {
          const type = cursor.nodeType;
          if (
            type === "comment" ||
            type === "line_comment" ||
            type === "block_comment" ||
            type === "multiline_comment" ||
            type === "documentation_comment" ||
            type === "hash_bang_line" ||
            type === "shebang"
          ) {
            logicalRanges.push([cursor.startIndex, cursor.endIndex]);
          } else if (isCOrCpp && type === "preproc_arg") {
            collectPreprocArgCommentRanges(
              parseText,
              cursor.startIndex,
              cursor.endIndex,
              key === "cpp",
              logicalRanges,
            );
          } else if (cursor.gotoFirstChild()) {
            continue;
          }
          while (!cursor.gotoNextSibling()) {
            if (!cursor.gotoParent()) {
              reachedRoot = true;
              break;
            }
          }
        }
      } finally {
        cursor.delete();
      }
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
  if (logicalRanges.length === 0) return source;
  const ranges: Array<readonly [number, number]> = spliced
    ? logicalRanges
        .filter(([s, e]) => e > s && s < spliced.origIdx.length && e - 1 < spliced.origIdx.length)
        .map(([s, e]) => [spliced.origIdx[s], spliced.origIdx[e - 1] + 1] as const)
    : logicalRanges;
  if (ranges.length === 0) return source;
  let out = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    if (start < pos) continue;
    out += source.slice(pos, start);
    for (let k = start; k < end; k++) {
      const c = source[k];
      out += c === "\r" || c === "\n" ? c : " ";
    }
    pos = end;
  }
  out += source.slice(pos);
  return out;
}
