import type { Parser } from "web-tree-sitter";

/**
 * Use the already-parsed Tree-sitter TS/TSX AST (when `tree.rootNode.hasError`) to locate anonymous
 * `export default abstract class { ... }` / `extends ...` / `implements ...` / `<T>` declarations
 * outside strings, template literals, regexes, JSX text, and comments, blanking only the exact
 * 8-char `abstract` keyword token so re-parsing succeeds with 1-for-1 offsets and zero regex/division
 * lexical ambiguity.
 */
export function blankAnonymousDefaultAbstractFromTree(
  tree: NonNullable<ReturnType<Parser["parse"]>>,
  source: string,
): string | null {
  if (!tree.rootNode.hasError || !/\bexport\b/.test(source) || !/\babstract\b/.test(source)) {
    return null;
  }
  const tokens: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  const cursor = tree.walk();
  try {
    let done = false;
    while (!done) {
      const t = cursor.nodeType;
      if (
        t === "comment" ||
        t === "string" ||
        t === "template_string" ||
        t === "regex" ||
        t === "jsx_text"
      ) {
        // Skip entire literal/comment/JSX-text subtree.
      } else if (cursor.gotoFirstChild()) {
        continue;
      } else {
        tokens.push({
          start: cursor.startIndex,
          end: cursor.endIndex,
          text: source.slice(cursor.startIndex, cursor.endIndex),
        });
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
  for (let i = 0; i + 4 < tokens.length; i++) {
    const prev = i > 0 ? tokens[i - 1].text : "";
    if (prev === "." || prev === "?.") continue;
    if (
      tokens[i].text === "export" &&
      tokens[i + 1].text === "default" &&
      tokens[i + 2].text === "abstract" &&
      tokens[i + 3].text === "class"
    ) {
      const next = tokens[i + 4].text;
      if (next === "{" || next === "<" || next === "extends" || next === "implements") {
        edits.push([tokens[i + 2].start, tokens[i + 2].end]);
      }
    }
  }
  if (edits.length === 0) return null;
  let out = "";
  let pos = 0;
  for (const [start, end] of edits) {
    out += source.slice(pos, start) + " ".repeat(end - start);
    pos = end;
  }
  out += source.slice(pos);
  return out;
}
