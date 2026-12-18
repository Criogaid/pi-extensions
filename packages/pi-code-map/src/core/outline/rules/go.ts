import type { Node as SyntaxNode } from "web-tree-sitter";
import { firstNonComment, namedChildrenOf, nodeNameSpan } from "../ast.ts";
import { childrenWithDocs, type NodeWithDoc } from "../doc-comments.ts";
import { extractGoReceiverType, extractNameInfo, type NameInfo } from "../names.ts";
import { collectParamSelfBindings } from "../param-bindings.ts";
import { compactSignature } from "../signature.ts";
import type { OutlineEntry } from "../types.ts";
import {
  type DeclSite,
  type LanguageRules,
  nameSpanOf,
  nodeSpan,
  pushEntry,
  qualify,
  type WalkContext,
} from "../walk-context.ts";

const TYPE_SPECS = new Set(["type_spec", "type_alias"]);
const CONST_SPECS = new Set(["const_spec"]);
const INTERFACE_METHODS = new Set(["method_elem"]);

function childrenOfType(parent: SyntaxNode, types: ReadonlySet<string>): NodeWithDoc[] {
  return childrenWithDocs(parent, parent.startPosition.row + 1).filter((c) =>
    types.has(c.node.type),
  );
}

interface DeclSpec extends NodeWithDoc {
  /** Node whose source range the entry covers. */
  readonly spanNode: SyntaxNode;
}

/**
 * Specs of a `type` or `const` declaration. Each spec of a parenthesized group gets its own span, so interior doc
 * comments stay strictly above it; an unparenthesized single spec (`type\nFoo struct {}`) keeps the declaration's span.
 */
function declarationSpecs(site: DeclSite, types: ReadonlySet<string>): DeclSpec[] {
  const { target, docStartLine: outerDoc } = site;
  const specs = childrenOfType(target, types);
  const isGrouped =
    specs.length > 1 || target.children.some((c) => c !== null && !c.isNamed && c.type === "(");
  return specs.map(({ node, docStartLine }, i) =>
    isGrouped
      ? { node, spanNode: node, docStartLine: docStartLine ?? (i === 0 ? outerDoc : undefined) }
      : { node, spanNode: target, docStartLine: outerDoc ?? docStartLine },
  );
}

/** The type a spec names, without parentheses around it. */
function specifiedType(typeSpec: SyntaxNode): SyntaxNode | null {
  let typeNode =
    typeSpec.childForFieldName("type") ??
    namedChildrenOf(typeSpec).find(
      (c) => c.type === "interface_type" || c.type === "parenthesized_type",
    ) ??
    null;
  while (typeNode?.type === "parenthesized_type") typeNode = firstNonComment(typeNode);
  return typeNode;
}

function typeKind(typeSpec: SyntaxNode): string {
  if (typeSpec.type === "type_alias") return "type";
  const type = specifiedType(typeSpec)?.type;
  return type === "struct_type" ? "struct" : type === "interface_type" ? "interface" : "type";
}

/** Method declarations of `type Store interface { Save() error }`, including parenthesized interface types. */
function emitInterfaceMethods(
  ctx: WalkContext,
  site: DeclSite,
  typeSpec: SyntaxNode,
  name: string,
): void {
  const typeNode = specifiedType(typeSpec);
  if (typeNode?.type !== "interface_type") return;
  for (const { node: method, docStartLine } of childrenOfType(typeNode, INTERFACE_METHODS)) {
    const nameNode =
      method.childForFieldName("name") ??
      namedChildrenOf(method).find((c) => c.type === "field_identifier" || c.type === "identifier");
    if (!nameNode) continue;
    pushEntry(ctx, {
      kind: method.type,
      name: nameNode.text,
      qualifiedName: qualify(ctx, [...site.scopePath, name], nameNode.text),
      signature: compactSignature(ctx, method),
      span: nodeSpan(method),
      nameSpan: nodeNameSpan(nameNode),
      paramBindings: collectParamSelfBindings(method, nameNode.text, ctx.spec.id),
      docStartLine,
      depth: site.depth + 1,
    });
  }
}

function emitTypes(ctx: WalkContext, site: DeclSite): number | null {
  const specs = declarationSpecs(site, TYPE_SPECS);
  if (specs.length === 0) return null;
  for (const { node, spanNode, docStartLine } of specs) {
    const nameNode = node.childForFieldName("name");
    const info: NameInfo = nameNode
      ? { name: nameNode.text, ...nodeNameSpan(nameNode) }
      : extractNameInfo(node);
    const signature = compactSignature(ctx, node);
    pushEntry(ctx, {
      kind: typeKind(node),
      name: info.name || signature.slice(0, 48),
      qualifiedName: qualify(ctx, site.scopePath, info.name),
      signature: `type ${signature}`,
      span: nodeSpan(spanNode),
      nameSpan: nameSpanOf(info),
      paramBindings: collectParamSelfBindings(node, info.name, ctx.spec.id),
      docStartLine,
      depth: site.depth,
    });
    if (info.name && site.depth < ctx.maxDepth) emitInterfaceMethods(ctx, site, node, info.name);
  }
  return site.index;
}

/** Source owned by one name of `const a, b = exprA, exprB`: the name and the initializer at the same position. */
function positionalSpans(
  name: SyntaxNode,
  value: SyntaxNode | undefined,
): OutlineEntry["attrSpans"] {
  const attrSpan = (node: SyntaxNode) => {
    const { startLine, endLine, endCol } = nodeSpan(node);
    return { startLine, endLine, startCol: node.startPosition.column, endCol };
  };
  return value ? [attrSpan(name), attrSpan(value)] : [attrSpan(name)];
}

function emitConsts(ctx: WalkContext, site: DeclSite): number {
  for (const { node, spanNode, docStartLine } of declarationSpecs(site, CONST_SPECS)) {
    const names = node
      .childrenForFieldName("name")
      .filter((n): n is SyntaxNode => n !== null && n.isNamed && n.type === "identifier");
    const valueList = node.childForFieldName("value");
    const values = valueList ? namedChildrenOf(valueList).filter((c) => c.type !== "comment") : [];
    for (const [i, nameNode] of names.entries()) {
      pushEntry(ctx, {
        kind: node.type,
        name: nameNode.text,
        qualifiedName: qualify(ctx, site.scopePath, nameNode.text),
        signature: `const ${compactSignature(ctx, node)}`,
        span: nodeSpan(spanNode),
        nameSpan: nodeNameSpan(nameNode),
        attrSpans: names.length > 1 ? positionalSpans(nameNode, values[i]) : undefined,
        docStartLine,
        depth: site.depth,
      });
    }
  }
  return site.index;
}

export const goRules: LanguageRules = {
  emit: (ctx, site) => {
    if (site.target.type === "type_declaration") return emitTypes(ctx, site);
    if (site.target.type === "const_declaration") return emitConsts(ctx, site);
    return null;
  },
  ownerOf: (target) => (target.type === "method_declaration" ? extractGoReceiverType(target) : ""),
};
