import type { Node as SyntaxNode } from "web-tree-sitter";
import { isCommentNode, namedChildrenOf, nodeEndLine } from "./ast.ts";

/**
 * Follows siblings in order and finds the contiguous standalone comment block directly above a declaration.
 * A comment on the line where the preceding code ends belongs to that code.
 */
export class DocCommentTracker {
  #block: { readonly startLine: number; endLine: number } | null;
  #lastCodeEndLine: number;

  constructor(
    lastCodeEndLine: number,
    block: { readonly startLine: number; readonly endLine: number } | null = null,
  ) {
    this.#lastCodeEndLine = lastCodeEndLine;
    this.#block = block === null ? null : { ...block };
  }

  comment(node: SyntaxNode): void {
    const startLine = node.startPosition.row + 1;
    const endLine = nodeEndLine(node);
    if (startLine === this.#lastCodeEndLine) {
      this.#block = null;
    } else if (this.#block !== null && startLine <= this.#block.endLine + 1) {
      this.#block.endLine = Math.max(this.#block.endLine, endLine);
    } else {
      this.#block = { startLine, endLine };
    }
  }

  /** A decorator or attribute keeps the comment directly above it attached to the declaration that follows. */
  attribute(node: SyntaxNode): void {
    const endLine = nodeEndLine(node);
    if (this.#block !== null) {
      if (node.startPosition.row + 1 > this.#block.endLine + 1) this.#block = null;
      else this.#block.endLine = Math.max(this.#block.endLine, endLine);
    }
    this.code(endLine);
  }

  code(endLine: number): void {
    this.#lastCodeEndLine = Math.max(this.#lastCodeEndLine, endLine);
  }

  /** Start line of the comment block attached to a declaration that begins on `anchorLine`; consumes the block. */
  take(anchorLine: number): number | undefined {
    const block = this.#block;
    this.#block = null;
    return block !== null && anchorLine <= block.endLine + 1 ? block.startLine : undefined;
  }
}

export interface NodeWithDoc {
  readonly node: SyntaxNode;
  readonly docStartLine: number | undefined;
}

/** Pair each non-comment child of `parent` with the comment block directly above it. */
export function childrenWithDocs(parent: SyntaxNode, lastCodeEndLine: number): NodeWithDoc[] {
  const docs = new DocCommentTracker(lastCodeEndLine);
  const out: NodeWithDoc[] = [];
  for (const child of namedChildrenOf(parent)) {
    if (isCommentNode(child)) {
      docs.comment(child);
      continue;
    }
    docs.code(nodeEndLine(child));
    out.push({ node: child, docStartLine: docs.take(child.startPosition.row + 1) });
  }
  return out;
}
