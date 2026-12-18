import type { Node as SyntaxNode } from "web-tree-sitter";
import { namedChildrenOf, nodeEndPos } from "../ast.ts";
import { isConstCppBinding, isDirectFunctionPrototype } from "../cpp-declarators.ts";
import { extractNameInfo, splitQualifiedName } from "../names.ts";
import { collectParamSelfBindings } from "../param-bindings.ts";
import { compactSignature } from "../signature.ts";
import {
  type DeclSite,
  effectiveStartLine,
  type LanguageRules,
  nameSpanOf,
  nodeSpan,
  pushEntry,
  qualify,
  siteSpan,
  type WalkContext,
  wrapperInherited,
} from "../walk-context.ts";

const CLASS_SPECIFIERS = new Set(["struct_specifier", "class_specifier", "union_specifier"]);

interface DefinedTag {
  readonly tag: SyntaxNode;
  readonly body: SyntaxNode;
}

function definedTag(declaration: SyntaxNode): DefinedTag | null {
  const typeNode = declaration.childForFieldName("type");
  if (!typeNode || (!CLASS_SPECIFIERS.has(typeNode.type) && typeNode.type !== "enum_specifier")) {
    return null;
  }
  const body = typeNode.childForFieldName("body");
  return body ? { tag: typeNode, body } : null;
}

function declaratorsOf(declaration: SyntaxNode): SyntaxNode[] {
  return declaration.childrenForFieldName("declarator").filter((d): d is SyntaxNode => d !== null);
}

function walkTagBody(
  ctx: WalkContext,
  site: DeclSite,
  { tag, body }: DefinedTag,
  scopeName: string,
): void {
  if (!ctx.spec.containerTypes.has(tag.type)) return;
  const scopePath = scopeName ? [...site.scopePath, scopeName] : site.scopePath;
  const inherited = CLASS_SPECIFIERS.has(tag.type)
    ? { enclosingNonClassScope: site.inherited.enclosingNonClassScope ?? site.scopePath }
    : undefined;
  ctx.walkChildren(body, site.depth + 1, scopePath, inherited);
}

function hasInlineDefinition(friend: SyntaxNode): boolean {
  return namedChildrenOf(friend).some(
    (c) =>
      c.type === "function_definition" ||
      (c.type === "template_declaration" && hasInlineDefinition(c)),
  );
}

/**
 * An inline `friend` definition in a class (`struct X { friend int value(X) { return 7; } };`) declares a non-member
 * function in the enclosing namespace. Forward `friend class Y;` and prototypes declare nothing here.
 */
function emitFriend(ctx: WalkContext, site: DeclSite): number {
  if (hasInlineDefinition(site.target)) {
    const scopePath = site.inherited.enclosingNonClassScope ?? site.scopePath;
    ctx.walkChildren(site.target, site.depth, scopePath, wrapperInherited(site));
  }
  return site.index;
}

/**
 * Every alias of a `typedef` (`typedef int First, Second;`, `typedef int (*Callback)(int);`), then the tag it defines and
 * that tag's members (`typedef struct Tag { ... } Alias;`).
 */
function emitTypedef(ctx: WalkContext, site: DeclSite): number {
  const { target } = site;
  const signature = compactSignature(ctx, target);
  const aliases: string[] = [];
  for (const declarator of declaratorsOf(target)) {
    const info = extractNameInfo(declarator);
    const name = info.name || declarator.text;
    if (!name) continue;
    aliases.push(name);
    pushEntry(ctx, {
      kind: target.type,
      name,
      qualifiedName: qualify(ctx, site.scopePath, name),
      signature,
      span: siteSpan(site),
      nameSpan: nameSpanOf(info),
      docStartLine: site.docStartLine,
      depth: site.depth,
    });
  }

  const defined = definedTag(target);
  if (!defined) return site.index;
  const tagInfo = extractNameInfo(defined.tag);
  if (tagInfo.name && !aliases.includes(tagInfo.name)) {
    pushEntry(ctx, {
      kind: defined.tag.type,
      name: tagInfo.name,
      qualifiedName: qualify(ctx, site.scopePath, tagInfo.name),
      signature: compactSignature(ctx, defined.tag),
      span: nodeSpan(defined.tag),
      nameSpan: nameSpanOf(tagInfo),
      docStartLine: undefined,
      depth: site.depth,
    });
  }
  walkTagBody(ctx, site, defined, tagInfo.name || (aliases[0] ?? ""));
  return site.index;
}

/**
 * Declarations and member declarations:
 * - the tag of `struct/class/union/enum Tag { ... } instance;`
 * - function and method prototypes (`int worker(int);`, `struct Foo { void save(); };`)
 * - file or namespace const/constexpr bindings, including const function pointers (`const int (*const table)(int) = 0;`)
 */
function emitDeclaration(ctx: WalkContext, site: DeclSite): number {
  const { target } = site;
  const defined = definedTag(target);
  const tagInfo = defined && extractNameInfo(defined.tag);
  if (defined && tagInfo?.name) {
    const span = nodeSpan(defined.tag);
    pushEntry(ctx, {
      kind: defined.tag.type,
      name: tagInfo.name,
      qualifiedName: qualify(ctx, site.scopePath, tagInfo.name),
      signature: compactSignature(ctx, defined.tag),
      span: { ...span, startLine: effectiveStartLine(site, span.startLine) },
      nameSpan: nameSpanOf(tagInfo),
      docStartLine: site.docStartLine,
      depth: site.depth,
    });
    walkTagBody(ctx, site, defined, tagInfo.name);
  }

  const declarators = declaratorsOf(target);
  const isMulti = declarators.length > 1;
  for (const [i, declarator] of declarators.entries()) {
    const isPrototype = isDirectFunctionPrototype(declarator);
    if (!isPrototype && !(target.type === "declaration" && isConstCppBinding(declarator, target)))
      continue;
    const info = extractNameInfo(declarator);
    if (!info.name) continue;
    const { shortName, fullName } = splitQualifiedName(info.name, ctx.spec.separator);
    const start = isMulti && i > 0 ? nodeSpan(declarator) : siteSpan(site);
    pushEntry(ctx, {
      kind: isPrototype ? "function_prototype" : target.type,
      name: shortName,
      qualifiedName: qualify(ctx, site.scopePath, fullName),
      signature: compactSignature(ctx, isMulti ? declarator : target),
      span: { ...start, ...nodeEndPos(isMulti ? declarator : site.child) },
      nameSpan: nameSpanOf(info),
      paramBindings: collectParamSelfBindings(declarator, shortName, ctx.spec.id),
      docStartLine: i === 0 ? site.docStartLine : undefined,
      depth: site.depth,
    });
  }
  return site.index;
}

export const cFamilyRules: LanguageRules = {
  emit: (ctx, site) => {
    const { target } = site;
    switch (target.type) {
      case "friend_declaration":
        return emitFriend(ctx, site);
      case "type_definition":
        return emitTypedef(ctx, site);
      case "declaration":
      case "field_declaration":
        return emitDeclaration(ctx, site);
      default:
        // A tag without a body (`struct Foo;`) is a forward declaration.
        return CLASS_SPECIFIERS.has(target.type) && !target.childForFieldName("body")
          ? site.index
          : null;
    }
  },
  bodyInherited: (site) =>
    CLASS_SPECIFIERS.has(site.target.type)
      ? { enclosingNonClassScope: site.inherited.enclosingNonClassScope ?? site.scopePath }
      : undefined,
};
