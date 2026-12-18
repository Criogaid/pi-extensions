import type { Node as SyntaxNode } from "web-tree-sitter";

export function nodeEndLine(node: SyntaxNode): number {
  if (node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row) {
    return node.endPosition.row;
  }
  return node.endPosition.row + 1;
}

/**
 * Compute `(endLine, endCol)` as a consistent pair: when Tree-sitter's exclusive end position sits at
 * column 0 of a later row (e.g. `#define F() work()\n`), `endLine` backs up to the preceding row and
 * `endCol` is omitted (end-of-line) instead of pairing column 0 with the earlier line.
 */
export function nodeEndPos(node: SyntaxNode): { endLine: number; endCol: number | undefined } {
  if (node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row) {
    return { endLine: node.endPosition.row, endCol: undefined };
  }
  return { endLine: node.endPosition.row + 1, endCol: node.endPosition.column };
}

/** AST node types that mark a declaration's body (so `{` inside destructured params is never confused with body). */
export const BODY_NODE_TYPES = new Set([
  "statement_block",
  "compound_statement",
  "block",
  "declaration_list",
  "field_declaration_list",
  "class_body",
  "interface_body",
  "object_type",
  "enum_body",
  "annotation_type_body",
  "struct_type",
  "interface_type",
  "enum_variant_list",
]);

export function namedChildrenOf(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((c): c is SyntaxNode => c !== null);
}

/** Return `node.text` up to `endIndex` with all AST `comment` descendants excised cleanly. */
export function textWithoutComments(node: SyntaxNode, endIndex = node.endIndex): string {
  const limit = Math.max(node.startIndex, Math.min(endIndex, node.endIndex));
  const raw = node.text.slice(0, limit - node.startIndex);
  const comments: Array<{ start: number; end: number }> = [];
  const collectComments = (n: SyntaxNode) => {
    if (n.startIndex >= limit) return;
    if (n.type === "comment" || n.type === "line_comment" || n.type === "block_comment") {
      comments.push({
        start: Math.max(0, n.startIndex - node.startIndex),
        end: Math.min(raw.length, n.endIndex - node.startIndex),
      });
      return;
    }
    for (const c of n.children) {
      if (c !== null && c.startIndex < limit) collectComments(c);
    }
  };
  collectComments(node);
  if (comments.length === 0) return raw;
  comments.sort((a, b) => a.start - b.start);
  let out = "";
  let pos = 0;
  for (const cm of comments) {
    if (cm.start < pos) continue;
    out += raw.slice(pos, cm.start);
    const leftCh = out.length > 0 ? out[out.length - 1] : "";
    const rightCh = cm.end < raw.length ? raw[cm.end] : "";
    if (/[A-Za-z0-9_]/.test(leftCh) && /[A-Za-z0-9_]/.test(rightCh)) {
      out += " ";
    }
    pos = cm.end;
  }
  out += raw.slice(pos);
  return out;
}

export function nodeNameSpan(node: SyntaxNode): {
  nameLine: number;
  nameCol: number;
  nameEndCol: number;
} {
  const startRow = node.startPosition.row;
  return {
    nameLine: startRow + 1,
    nameCol: node.startPosition.column,
    nameEndCol: node.endPosition.row === startRow ? node.endPosition.column : Infinity,
  };
}

export function unwrapJsParens(n: SyntaxNode): SyntaxNode {
  let cur = n;
  while (true) {
    if (cur.type === "parenthesized_expression") {
      const innerNode = namedChildrenOf(cur).find((c) => c.type !== "comment");
      if (!innerNode) break;
      cur = innerNode;
      continue;
    }
    if (
      cur.type === "satisfies_expression" ||
      cur.type === "as_expression" ||
      cur.type === "non_null_expression"
    ) {
      const innerNode = namedChildrenOf(cur).find((c) => c.type !== "comment");
      if (!innerNode) break;
      cur = innerNode;
      continue;
    }
    if (cur.type === "type_assertion") {
      const kids = namedChildrenOf(cur).filter((c) => c.type !== "comment");
      const innerNode = kids.length > 0 ? kids[kids.length - 1] : undefined;
      if (!innerNode) break;
      cur = innerNode;
      continue;
    }
    break;
  }
  return cur;
}

export function isCommentNode(node: SyntaxNode): boolean {
  return node.type === "comment" || node.type === "line_comment" || node.type === "block_comment";
}

export function firstNonComment(node: SyntaxNode): SyntaxNode | null {
  return namedChildrenOf(node).find((c) => c.type !== "comment") ?? null;
}
