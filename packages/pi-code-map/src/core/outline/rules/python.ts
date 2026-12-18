import type { Node as SyntaxNode } from "web-tree-sitter";
import { namedChildrenOf, nodeEndLine } from "../ast.ts";
import { type Inherited, type LanguageRules, TRANSPARENT_WRAPPERS } from "../walk-context.ts";

/** Control-flow statements and clauses that execute in the enclosing module or class namespace without a new scope. */
const TRANSPARENT_STATEMENTS = new Set([
  "if_statement",
  "elif_clause",
  "else_clause",
  "try_statement",
  "except_clause",
  "finally_clause",
  "with_statement",
  "for_statement",
  "while_statement",
  "match_statement",
  "case_clause",
  "block",
]);

/**
 * Tree-sitter attaches standalone `#` comments before the first statement of a body as siblings of `body` under the
 * definition. They document that first statement.
 */
function commentsBeforeBody(definition: SyntaxNode, body: SyntaxNode): Inherited | undefined {
  const definitionLine = definition.startPosition.row + 1;
  let lead: { readonly startLine: number; readonly endLine: number } | undefined;
  for (const sibling of namedChildrenOf(definition)) {
    if (sibling.id === body.id) break;
    const startLine = sibling.startPosition.row + 1;
    if (startLine === definitionLine) continue;
    if (sibling.type !== "comment") {
      lead = undefined;
      continue;
    }
    const endLine = nodeEndLine(sibling);
    lead =
      lead !== undefined && startLine <= lead.endLine + 1
        ? { startLine: lead.startLine, endLine: Math.max(lead.endLine, endLine) }
        : { startLine, endLine };
  }
  return lead && { docStartLine: lead.startLine, docEndLine: lead.endLine };
}

export const pythonRules: LanguageRules = {
  isTransparent: (child) =>
    TRANSPARENT_WRAPPERS.has(child.type) || TRANSPARENT_STATEMENTS.has(child.type),
  bodyInherited: (site, body) => commentsBeforeBody(site.target, body),
};
