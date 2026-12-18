import type { Node as SyntaxNode } from "web-tree-sitter";
import { sliceHeadSafe } from "../text.ts";
import { BODY_NODE_TYPES, namedChildrenOf } from "./ast.ts";
import type { WalkContext } from "./walk-context.ts";

export const MAX_SIGNATURE_CHARS = 160;

/** A declaration without a recognizable body contributes at most this many source lines to its signature. */
const MAX_BODYLESS_SIGNATURE_LINES = 24;

/**
 * Derive a compact single-line signature using the AST body boundary (never naively
 * splitting on `{`, which breaks destructured parameters like `fn({ a, b })`).
 * `bodyOwner` names the node holding the body when it is not `node` itself; `startIndex` reaches back to a
 * leading keyword that was blanked before parsing.
 */
export function compactSignature(
  ctx: WalkContext,
  node: SyntaxNode,
  {
    bodyOwner = node,
    startIndex = node.startIndex,
  }: { readonly bodyOwner?: SyntaxNode; readonly startIndex?: number } = {},
): string {
  const bodyNode =
    bodyOwner.type === "object"
      ? bodyOwner
      : (bodyOwner.childForFieldName("body") ??
        namedChildrenOf(bodyOwner).find((c) => BODY_NODE_TYPES.has(c.type)));

  const start = Math.min(startIndex, node.startIndex);
  const rawText =
    ctx.originalSource !== null ? ctx.originalSource.slice(start, node.endIndex) : node.text;
  const headerText =
    bodyNode && bodyNode.startIndex > start
      ? rawText.slice(0, bodyNode.startIndex - start)
      : rawText.split(/\r?\n/).slice(0, MAX_BODYLESS_SIGNATURE_LINES).join(" ");

  let sig = headerText
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .trim();

  if (sig.endsWith("{")) sig = sig.slice(0, -1).trimEnd();
  if (sig.length > MAX_SIGNATURE_CHARS) {
    const cut = sliceHeadSafe(sig, MAX_SIGNATURE_CHARS - 2).replace(/[\s,]+$/, "");
    sig = cut.includes("(") && !cut.includes(")") ? `${cut}, …)` : `${cut}…`;
  }
  return sig;
}
