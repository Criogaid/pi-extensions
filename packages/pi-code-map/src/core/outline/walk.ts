import type { Node as SyntaxNode } from "web-tree-sitter";
import { BODY_NODE_TYPES, isCommentNode, namedChildrenOf, nodeEndLine, nodeEndPos } from "./ast.ts";
import { DocCommentTracker } from "./doc-comments.ts";
import type { LangSpec } from "./languages.ts";
import { extractNameInfo, normalizeIdentifierForSpec, splitQualifiedName } from "./names.ts";
import { collectParamSelfBindings } from "./param-bindings.ts";
import { LANGUAGE_RULES } from "./rules/index.ts";
import { compactSignature } from "./signature.ts";
import type { OutlineEntry } from "./types.ts";
import {
  type DeclSite,
  effectiveStartLine,
  type Inherited,
  nameSpanOf,
  pushEntry,
  qualify,
  TRANSPARENT_WRAPPERS,
  type WalkContext,
  wrapperInherited,
} from "./walk-context.ts";

const MODULE_NODES = new Set(["internal_module", "module"]);

/** Find the declaration inside an export, decorator, template, or namespace-expression wrapper; `child` when there is none. */
function unwrapTarget(spec: LangSpec, child: SyntaxNode): SyntaxNode {
  if (child.type === "expression_statement") {
    const inner = namedChildrenOf(child);
    return inner.length === 1 && MODULE_NODES.has(inner[0].type) ? inner[0] : child;
  }
  if (
    child.type !== "export_statement" &&
    child.type !== "decorated_definition" &&
    child.type !== "template_declaration"
  ) {
    return child;
  }
  // Consecutive templates (`template<class T>\ntemplate<class U>\nvoid Outer<T>::save(U) {}`) wrap one declaration.
  let host = child;
  while (host.type === "template_declaration") {
    const next = namedChildrenOf(host).find((c) => c.type === "template_declaration");
    if (!next) break;
    host = next;
  }
  const inner = namedChildrenOf(host);
  return (
    inner.find((c) => TRANSPARENT_WRAPPERS.has(c.type)) ??
    inner.find((c) => spec.declTypes.has(c.type)) ??
    inner.find((c) => c.type === "friend_declaration") ??
    child
  );
}

/** What the children of the transparent wrapper `site.child` inherit. */
function transparentInherited(site: DeclSite): Inherited {
  const { child, inherited } = site;
  if (child.type === "ambient_declaration") {
    // `declare` lends its start line and doc to a single prefixed declaration (`declare function f(): void`),
    // NOT to the members of an ambient block (`declare global { interface First {} interface Second {} }`).
    const hasBlock = namedChildrenOf(child).some(
      (c) => c.type === "statement_block" || c.type === "declaration_list",
    );
    return { exported: inherited.exported, ...(hasBlock ? {} : wrapperInherited(site)) };
  }
  if (child.type === "statement_block" || child.type === "declaration_list") {
    return {
      exported: inherited.exported,
      enclosingNonClassScope: inherited.enclosingNonClassScope,
    };
  }
  return inherited;
}

/** Emit a declaration whose node type alone identifies it, walk its members, and return the scope of its body. */
function emitDeclaration(ctx: WalkContext, site: DeclSite): readonly string[] {
  const { spec } = ctx;
  const { child, target } = site;
  const rules = LANGUAGE_RULES[spec.id];
  const nameInfo = extractNameInfo(target);

  const childStartLine = child.startPosition.row + 1;
  const keyword =
    ctx.restoredKeywords.get(child.startIndex) ?? ctx.restoredKeywords.get(target.startIndex);
  let startLine = childStartLine;
  let startCol = child.startPosition.column;
  if (keyword && keyword.startLine <= childStartLine) {
    startLine = keyword.startLine;
    startCol = keyword.startCol;
  }
  if (site.attrStart && site.attrStart.line <= startLine) {
    startCol =
      site.attrStart.line < startLine ? site.attrStart.col : Math.min(site.attrStart.col, startCol);
  }

  const signature = compactSignature(ctx, target, { startIndex: keyword?.startIndex });
  const rawName = nameInfo.name || signature.slice(0, 48);
  // Symbol identity drops C# verbatim (`@Work`), Rust raw (`r#run`), and JS/TS escaped (`add`) spellings, which
  // `signature` keeps. A name decoded from a literal is final: `['\\u0061']` must not be decoded twice.
  const normalizedName = nameInfo.alreadyNormalized
    ? rawName
    : normalizeIdentifierForSpec(rawName, spec.id);
  const { shortName: name, fullName: spelledName } = splitQualifiedName(
    normalizedName,
    spec.separator,
  );
  const { scopePath, fullName } = rules.resolveScope?.(target, site.scopePath, spelledName) ?? {
    scopePath: site.scopePath,
    fullName: spelledName,
  };
  const owner = rules.ownerOf?.(target);
  const memberName = owner && fullName ? `${owner}${spec.separator}${fullName}` : fullName;

  pushEntry(ctx, {
    kind: target.type,
    name,
    qualifiedName: memberName ? qualify(ctx, scopePath, memberName) : "",
    signature,
    span: { startLine: effectiveStartLine(site, startLine), startCol, ...nodeEndPos(child) },
    nameSpan: nameSpanOf(nameInfo),
    paramBindings: collectParamSelfBindings(target, name, spec.id),
    docStartLine: site.docStartLine,
    depth: site.depth,
  });

  const bodyScope = nameInfo.name ? [...scopePath, fullName] : scopePath;
  rules.walkMembers?.(ctx, site, name);
  if (spec.containerTypes.has(target.type) && target.type !== "file_scoped_namespace_declaration") {
    const body = target.childForFieldName("body") ?? target;
    ctx.walkChildren(body, site.depth + 1, bodyScope, rules.bodyInherited?.(site, body));
  }
  return bodyScope;
}

function walkChildren(
  ctx: WalkContext,
  parent: SyntaxNode,
  initialDepth: number,
  initialScopePath: readonly string[],
  inherited: Inherited,
): void {
  const { spec } = ctx;
  const rules = LANGUAGE_RULES[spec.id];
  let depth = initialDepth;
  let scopePath = initialScopePath;
  let attrStart: DeclSite["attrStart"] = null;
  const docs = new DocCommentTracker(
    BODY_NODE_TYPES.has(parent.type) ? parent.startPosition.row + 1 : 0,
    inherited.docStartLine !== undefined
      ? {
          startLine: inherited.docStartLine,
          endLine: inherited.docEndLine ?? inherited.docStartLine,
        }
      : null,
  );

  const siblings = namedChildrenOf(parent);
  for (let index = 0; index < siblings.length && depth <= ctx.maxDepth; index++) {
    const child = siblings[index];
    if (isCommentNode(child)) {
      docs.comment(child);
      continue;
    }
    if (child.type === "decorator" || child.type === "attribute_item") {
      attrStart ??= { line: child.startPosition.row + 1, col: child.startPosition.column };
      docs.attribute(child);
      continue;
    }

    docs.code(nodeEndLine(child));
    const childStartLine = child.startPosition.row + 1;
    const isTransparent =
      rules.isTransparent?.(child, parent) ?? TRANSPARENT_WRAPPERS.has(child.type);
    const site: DeclSite = {
      siblings,
      index,
      child,
      target: isTransparent ? child : unwrapTarget(spec, child),
      depth,
      scopePath,
      inherited,
      isExported: Boolean(inherited.exported) || child.type === "export_statement",
      attrStart,
      docStartLine: docs.take(Math.min(childStartLine, attrStart?.line ?? childStartLine)),
    };
    attrStart = null;

    if (isTransparent) {
      ctx.walkChildren(child, depth, scopePath, transparentInherited(site));
      continue;
    }
    if (site.target !== child && TRANSPARENT_WRAPPERS.has(site.target.type)) {
      ctx.walkChildren(site.target, depth, scopePath, {
        exported: site.isExported,
        ...wrapperInherited(site),
      });
      continue;
    }
    const lastIndex = rules.emit?.(ctx, site) ?? null;
    if (lastIndex !== null) {
      index = lastIndex;
      docs.code(nodeEndLine(siblings[lastIndex]));
      continue;
    }
    if (!spec.declTypes.has(site.target.type)) continue;
    const bodyScope = emitDeclaration(ctx, site);
    // C# `namespace N;` scopes every declaration after it in the compilation unit.
    if (site.target.type === "file_scoped_namespace_declaration") {
      scopePath = bodyScope;
      depth++;
    }
  }
}

/** Collect the outline entries of a parsed tree, down to `maxDepth`. */
export function collectEntries(
  root: SyntaxNode,
  options: Pick<WalkContext, "spec" | "maxDepth" | "originalSource" | "restoredKeywords">,
): OutlineEntry[] {
  const ctx: WalkContext = {
    ...options,
    out: [],
    walkChildren: (node, depth, scopePath, inherited = {}) => {
      if (depth <= options.maxDepth) walkChildren(ctx, node, depth, scopePath, inherited);
    },
  };
  ctx.walkChildren(root, 0, []);
  return ctx.out;
}
