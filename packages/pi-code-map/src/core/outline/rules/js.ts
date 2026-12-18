import type { Node as SyntaxNode } from "web-tree-sitter";
import {
  firstNonComment,
  namedChildrenOf,
  nodeEndPos,
  nodeNameSpan,
  unwrapJsParens,
} from "../ast.ts";
import { childrenWithDocs, type NodeWithDoc } from "../doc-comments.ts";
import {
  extractNameInfo,
  extractStaticJsPropertyName,
  normalizeIdentifierForSpec,
} from "../names.ts";
import { collectParamSelfBindings, collectPatternIdentifiers } from "../param-bindings.ts";
import { compactSignature } from "../signature.ts";
import {
  type DeclSite,
  type EntryParts,
  type EntrySpan,
  type Inherited,
  type LanguageRules,
  nameSpanOf,
  nodeSpan,
  pushEntry,
  qualify,
  siteSpan,
  TRANSPARENT_WRAPPERS,
  type WalkContext,
} from "../walk-context.ts";

/** Control-flow statements whose bodies may contain `var` declarations hoisted to the surrounding module or namespace. */
const VAR_HOIST_CONTAINERS = new Set([
  "if_statement",
  "else_clause",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "try_statement",
  "catch_clause",
  "finally_clause",
  "switch_statement",
  "switch_body",
  "switch_case",
  "switch_default",
  "with_statement",
  "labeled_statement",
  "statement_block",
]);

/** Parents whose `statement_block` child is a declaration body, not a standalone lexical block. */
const BLOCK_BODY_PARENTS = new Set(["ambient_declaration", "internal_module", "module"]);

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"]);

const isDefaultExportExpr = (n: SyntaxNode): boolean =>
  n.type === "class" || n.type === "object" || FUNCTION_VALUES.has(n.type);

/** Walk the members of a class expression or object literal bound to a name. */
function walkValueMembers(
  ctx: WalkContext,
  value: SyntaxNode,
  depth: number,
  scopePath: readonly string[],
  objectInherited?: Inherited,
): void {
  if (value.type === "class") {
    ctx.walkChildren(value.childForFieldName("body") ?? value, depth, scopePath);
  } else if (value.type === "object") {
    ctx.walkChildren(value, depth, scopePath, objectInherited);
  }
}

function isInterestingVarDeclarator(vd: SyntaxNode): boolean {
  const span = vd.endPosition.row - vd.startPosition.row;
  if (span >= 3) return true;
  const rawVal = vd.childForFieldName("value");
  const val = rawVal ? unwrapJsParens(rawVal) : null;
  if (val) {
    if (val.type === "class" || FUNCTION_VALUES.has(val.type)) return true;
    if (val.type === "object" && namedChildrenOf(val).some((c) => c.type === "method_definition"))
      return true;
  }
  const txt = vd.text;
  return txt.includes("=>") || txt.includes("function") || txt.includes("class ");
}

/** Emit one entry per binding, including destructured ones, and walk class or object values of plain identifiers. */
function emitVariableDeclarators(
  ctx: WalkContext,
  site: DeclSite,
  decl: SyntaxNode,
  options: {
    readonly span: EntrySpan;
    readonly docStartLine: number | undefined;
    readonly isExported: boolean;
    /** Whether destructuring patterns are listed even for a declaration that is neither exported nor `const`. */
    readonly listsPatterns: boolean;
  },
): void {
  const { span } = options;
  const keyword = /^\s*(const|let|var)\b/.exec(decl.text)?.[1];
  const alwaysListed = options.isExported || keyword === "const";
  const declarators = namedChildrenOf(decl).filter((c) => c.type === "variable_declarator");
  const isMulti = declarators.length > 1;
  for (const [di, vd] of declarators.entries()) {
    const nameNode = vd.childForFieldName("name");
    if (!nameNode) continue;
    if (!alwaysListed && !isInterestingVarDeclarator(vd)) continue;

    const boundIds: SyntaxNode[] = [];
    if (nameNode.type === "identifier") boundIds.push(nameNode);
    else if (alwaysListed || options.listsPatterns) collectPatternIdentifiers(nameNode, boundIds);
    if (boundIds.length === 0) continue;

    const ownStart = isMulti && di > 0 ? nodeSpan(vd) : span;
    const ownEnd = isMulti ? nodeEndPos(vd) : span;
    const rawValue = vd.childForFieldName("value");
    const value = nameNode.type === "identifier" && rawValue ? unwrapJsParens(rawValue) : null;
    const bindingKind = keyword === "const" ? "const" : keyword ? "variable" : decl.type;
    const entry = {
      kind: value ? valueKind(value, { callable: "function", other: bindingKind }) : bindingKind,
      signature: isMulti
        ? `${keyword ?? "const"} ${compactSignature(ctx, vd)}`
        : compactSignature(ctx, decl),
      span: {
        startLine: ownStart.startLine,
        startCol: ownStart.startCol,
        endLine: ownEnd.endLine,
        endCol: ownEnd.endCol,
      },
      docStartLine: di === 0 ? options.docStartLine : undefined,
      depth: site.depth,
    };
    for (const idNode of boundIds) {
      const name = normalizeIdentifierForSpec(idNode.text, ctx.spec.id);
      pushEntry(ctx, {
        ...entry,
        name,
        qualifiedName: qualify(ctx, site.scopePath, name),
        nameSpan: nodeNameSpan(idNode),
        paramBindings: collectParamSelfBindings(vd, name, ctx.spec.id),
      });
    }

    if (value) {
      const scope = normalizeIdentifierForSpec(nameNode.text, ctx.spec.id);
      walkValueMembers(ctx, value, site.depth + 1, [...site.scopePath, scope]);
    }
  }
}

function collectHoistedVars(node: SyntaxNode, out: NodeWithDoc[]): void {
  // Ignore trailing inline comments on the block opener line (e.g. `if (!init) { // initialize`).
  const openerLine = node.type === "statement_block" ? node.startPosition.row + 1 : 0;
  for (const child of childrenWithDocs(node, openerLine)) {
    if (child.node.type === "variable_declaration") out.push(child);
    else if (VAR_HOIST_CONTAINERS.has(child.node.type)) collectHoistedVars(child.node, out);
  }
}

/**
 * `var` declarations hoisted out of control flow (`if`/`try`/`for`/`while`/`switch`) and standalone lexical blocks
 * (`{ const hidden = 1; var init = () => 3; }`); `let` and `const` stay block-scoped.
 */
function emitHoistedVars(ctx: WalkContext, site: DeclSite): number {
  const hoisted: NodeWithDoc[] = [];
  collectHoistedVars(site.target, hoisted);
  for (const { node, docStartLine } of hoisted) {
    emitVariableDeclarators(ctx, site, node, {
      span: nodeSpan(node),
      docStartLine,
      isExported: false,
      listsPatterns: true,
    });
  }
  return site.index;
}

function emitDefaultExport(
  ctx: WalkContext,
  site: DeclSite,
  expr: SyntaxNode,
  parts: Pick<EntryParts, "signature" | "span"> & {
    readonly anonymousNameSpan: EntryParts["nameSpan"];
  },
): void {
  const info = extractNameInfo(expr);
  const name = info.name ? normalizeIdentifierForSpec(info.name, ctx.spec.id) : "default";
  pushEntry(ctx, {
    kind: expr.type,
    name,
    qualifiedName: qualify(ctx, site.scopePath, name),
    signature: parts.signature,
    span: parts.span,
    nameSpan: info.name ? nameSpanOf(info) : parts.anonymousNameSpan,
    paramBindings: expr.type === "object" ? {} : collectParamSelfBindings(expr, name, ctx.spec.id),
    docStartLine: site.docStartLine,
    depth: site.depth,
  });
  walkValueMembers(ctx, expr, site.depth + 1, [...site.scopePath, name]);
}

/**
 * `export default class { method(){} }`, `export default function () {}`, and `export default function* () {}`, including
 * nested parentheses and comments, ONLY when the `default` token is present (never TS `export = ...`).
 */
function emitExportStatement(ctx: WalkContext, site: DeclSite): number | null {
  const defaultToken = site.target.children.find(
    (c) => c !== null && !c.isNamed && c.type === "default",
  );
  const expr = namedChildrenOf(site.target).map(unwrapJsParens).find(isDefaultExportExpr);
  if (!defaultToken || !expr) return null;
  emitDefaultExport(ctx, site, expr, {
    signature: compactSignature(ctx, site.target, { bodyOwner: expr }),
    span: siteSpan(site),
    anonymousNameSpan: nodeNameSpan(defaultToken),
  });
  return site.index;
}

function nextNonCommentIndex(siblings: readonly SyntaxNode[], from: number): number {
  let i = from + 1;
  while (siblings[i]?.type === "comment") i++;
  return i;
}

interface SplitDefaultExport {
  readonly expr: SyntaxNode;
  readonly defaultNode: SyntaxNode;
  readonly lastIndex: number;
}

/** Find the pieces of a multiline `export\ndefault (function () {});` / `export\ndefault class {}` that Tree-sitter parsed as separate statements. */
function findSplitDefaultExport({ siblings, index }: DeclSite): SplitDefaultExport | null {
  const nextIndex = nextNonCommentIndex(siblings, index);
  const next = siblings[nextIndex];
  if (next?.type === "expression_statement") {
    const call = firstNonComment(next);
    if (call?.type !== "call_expression") return null;
    const callee = call.childForFieldName("function");
    const args = call.childForFieldName("arguments");
    if (callee?.type !== "identifier" || callee.text !== "default" || !args) return null;
    const firstArg = firstNonComment(args);
    const expr = firstArg && unwrapJsParens(firstArg);
    return expr && isDefaultExportExpr(expr)
      ? { expr, defaultNode: callee, lastIndex: nextIndex }
      : null;
  }
  if (next?.type === "ERROR" && next.text.trim() === "default") {
    const lastIndex = nextNonCommentIndex(siblings, nextIndex);
    const statement = siblings[lastIndex];
    if (statement?.type !== "expression_statement") return null;
    const inner = firstNonComment(statement);
    const expr = inner && unwrapJsParens(inner);
    return expr && isDefaultExportExpr(expr) ? { expr, defaultNode: next, lastIndex } : null;
  }
  return null;
}

function emitSplitDefaultExport(ctx: WalkContext, site: DeclSite): number | null {
  const split = findSplitDefaultExport(site);
  if (!split) return null;
  emitDefaultExport(ctx, site, split.expr, {
    signature:
      split.expr.type === "object"
        ? "export default"
        : `export default ${compactSignature(ctx, split.expr)}`,
    span: { ...siteSpan(site), ...nodeEndPos(site.siblings[split.lastIndex]) },
    anonymousNameSpan: { nameLine: split.defaultNode.startPosition.row + 1 },
  });
  return split.lastIndex;
}

function isModuleExports(n: SyntaxNode | null): boolean {
  const object = n?.type === "member_expression" ? n.childForFieldName("object") : null;
  return (
    object?.type === "identifier" &&
    object.text === "module" &&
    n?.childForFieldName("property")?.text === "exports"
  );
}

interface PropertyKey {
  readonly name: string;
  readonly spanNode: SyntaxNode;
}

function staticPropertyKey(ctx: WalkContext, keyNode: SyntaxNode | null): PropertyKey | null {
  const key = keyNode ? extractStaticJsPropertyName(keyNode) : null;
  if (!key?.name) return null;
  return {
    name: key.fromLiteral ? key.name : normalizeIdentifierForSpec(key.name, ctx.spec.id),
    spanNode: key.spanNode,
  };
}

/** The property a CommonJS assignment exports: `exports.save`, `exports['save']`, `module.exports.save`. */
function commonJsExportKey(ctx: WalkContext, left: SyntaxNode): PropertyKey | null {
  if (left.type !== "member_expression" && left.type !== "subscript_expression") return null;
  const object = left.childForFieldName("object");
  if (!(object?.type === "identifier" && object.text === "exports") && !isModuleExports(object))
    return null;
  if (left.type === "subscript_expression")
    return staticPropertyKey(ctx, left.childForFieldName("index"));
  const property = left.childForFieldName("property");
  return property
    ? { name: normalizeIdentifierForSpec(property.text, ctx.spec.id), spanNode: property }
    : null;
}

/** Kinds of an exported or object property value that is not a class. */
interface ValueKinds {
  readonly callable: string;
  readonly other: string;
}

const EXPORT_KINDS: ValueKinds = { callable: "function", other: "variable" };
const MEMBER_KINDS: ValueKinds = { callable: "method", other: "property" };

function valueKind(value: SyntaxNode, { callable, other }: ValueKinds): string {
  if (value.type === "class") return "class";
  return FUNCTION_VALUES.has(value.type) ? callable : other;
}

function emitNamedValue(
  ctx: WalkContext,
  site: DeclSite,
  key: PropertyKey,
  value: SyntaxNode,
  kinds: ValueKinds,
): void {
  pushEntry(ctx, {
    kind: valueKind(value, kinds),
    name: key.name,
    qualifiedName: qualify(ctx, site.scopePath, key.name),
    signature: compactSignature(ctx, site.target),
    span: siteSpan(site),
    nameSpan: nodeNameSpan(key.spanNode),
    paramBindings: FUNCTION_VALUES.has(value.type)
      ? collectParamSelfBindings(value, key.name, ctx.spec.id)
      : {},
    docStartLine: site.docStartLine,
    depth: site.depth,
  });
}

/** `module.exports = { ... }`, `module.exports = class/function`, `exports.save = ...`, `module.exports['load'] = ...`. */
function emitCommonJsExport(
  ctx: WalkContext,
  site: DeclSite,
  assignment: SyntaxNode,
): number | null {
  const left = assignment.childForFieldName("left");
  const rawRight = assignment.childForFieldName("right");
  if (!left || !rawRight) return null;
  const right = unwrapJsParens(rawRight);
  const scopeOf = (name: string): readonly string[] => [...site.scopePath, name];

  if (isModuleExports(left)) {
    if (right.type === "object") {
      ctx.walkChildren(right, site.depth, site.scopePath, { allowScalarPairs: true });
      return site.index;
    }
    if (!isDefaultExportExpr(right)) return null;
    const nameNode = right.childForFieldName("name");
    const key: PropertyKey = {
      name: nameNode?.text ? normalizeIdentifierForSpec(nameNode.text, ctx.spec.id) : "default",
      spanNode: nameNode ?? left.childForFieldName("property") ?? left,
    };
    emitNamedValue(ctx, site, key, right, EXPORT_KINDS);
    walkValueMembers(ctx, right, site.depth + 1, scopeOf(key.name));
    return site.index;
  }

  const key = commonJsExportKey(ctx, left);
  if (!key?.name) return null;
  emitNamedValue(ctx, site, key, right, EXPORT_KINDS);
  walkValueMembers(ctx, right, site.depth + 1, scopeOf(key.name), { allowScalarPairs: true });
  return site.index;
}

function emitExpressionStatement(ctx: WalkContext, site: DeclSite): number | null {
  const children = namedChildrenOf(site.target);
  if (children.length !== 1) return null;
  const [expr] = children;
  if (expr.type === "assignment_expression") return emitCommonJsExport(ctx, site, expr);
  if (expr.type === "identifier" && expr.text === "export")
    return emitSplitDefaultExport(ctx, site);
  return null;
}

/** Shorthand property of a CommonJS named object export: `exports.Api = { TIMEOUT };` -> `Api.TIMEOUT`. */
function emitShorthandProperty(ctx: WalkContext, site: DeclSite): number {
  const name = normalizeIdentifierForSpec(site.target.text, ctx.spec.id);
  if (site.inherited.allowScalarPairs && site.scopePath.length > 0 && name) {
    emitNamedValue(ctx, site, { name, spanNode: site.target }, site.target, MEMBER_KINDS);
  }
  return site.index;
}

/**
 * Object literal properties holding functions, classes, or nested objects
 * (`export const Api = { save: () => 1, nested: { go: () => 2 } };`), and scalars where the object is a CommonJS export.
 */
function emitObjectPair(ctx: WalkContext, site: DeclSite): number {
  const rawValue = site.target.childForFieldName("value");
  const key = staticPropertyKey(ctx, site.target.childForFieldName("key"));
  if (!rawValue || !key?.name) return site.index;
  const value = unwrapJsParens(rawValue);
  const { allowScalarPairs } = site.inherited;
  const isListed = allowScalarPairs || value.type === "class" || FUNCTION_VALUES.has(value.type);
  if (isListed) emitNamedValue(ctx, site, key, value, MEMBER_KINDS);
  walkValueMembers(ctx, value, site.depth + 1, [...site.scopePath, key.name], { allowScalarPairs });
  return site.index;
}

function emit(ctx: WalkContext, site: DeclSite): number | null {
  const { target } = site;
  if (VAR_HOIST_CONTAINERS.has(target.type)) return emitHoistedVars(ctx, site);
  switch (target.type) {
    case "lexical_declaration":
    case "variable_declaration":
      emitVariableDeclarators(ctx, site, target, {
        span: siteSpan(site),
        docStartLine: site.docStartLine,
        isExported: site.isExported,
        listsPatterns: false,
      });
      return site.index;
    case "export_statement":
      return emitExportStatement(ctx, site);
    case "expression_statement":
      return emitExpressionStatement(ctx, site);
    case "shorthand_property_identifier":
      return emitShorthandProperty(ctx, site);
    case "pair":
      return emitObjectPair(ctx, site);
    default:
      return null;
  }
}

function collectDirectObjectTypes(node: SyntaxNode | null, out: SyntaxNode[]): void {
  if (!node) return;
  if (node.type === "object_type") {
    out.push(node);
    return;
  }
  if (node.type === "parenthesized_type" || node.type === "intersection_type") {
    for (const c of namedChildrenOf(node)) collectDirectObjectTypes(c, out);
  }
}

export const jsRules: LanguageRules = {
  isTransparent: (child, parent) =>
    child.type === "statement_block"
      ? BLOCK_BODY_PARENTS.has(parent.type)
      : TRANSPARENT_WRAPPERS.has(child.type),
  emit,
  /** Members of object types in a type alias: `type Api = Base & { save(): void }`. */
  walkMembers: (ctx, site, name) => {
    if (site.target.type !== "type_alias_declaration" || !name) return;
    const objectTypes: SyntaxNode[] = [];
    collectDirectObjectTypes(site.target.childForFieldName("value"), objectTypes);
    for (const ot of objectTypes) ctx.walkChildren(ot, site.depth + 1, [...site.scopePath, name]);
  },
};
