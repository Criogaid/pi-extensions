import type { Node as SyntaxNode } from "web-tree-sitter";
import { nodeEndPos } from "./ast.ts";
import type { LangSpec } from "./languages.ts";
import type { NameInfo } from "./names.ts";
import type { collectParamSelfBindings } from "./param-bindings.ts";
import type { OutlineEntry } from "./types.ts";

/** Original position of a leading keyword that a length-preserving normalizer blanked before parsing. */
export interface RestoredKeyword {
  readonly startIndex: number;
  readonly startLine: number;
  readonly startCol: number;
}

/** What a wrapper or container passes down to the declarations inside it. */
export interface Inherited {
  readonly exported?: boolean;
  readonly outerStartLine?: number;
  readonly docStartLine?: number;
  readonly docEndLine?: number;
  /** Nearest scope outside every enclosing C++ class, where an inline `friend` definition lives. */
  readonly enclosingNonClassScope?: readonly string[];
  /** CommonJS export objects list scalar properties too. */
  readonly allowScalarPairs?: boolean;
}

export interface WalkContext {
  readonly spec: LangSpec;
  readonly maxDepth: number;
  readonly out: OutlineEntry[];
  /** Unmodified source when the parsed text differs from it at identical offsets, else null. */
  readonly originalSource: string | null;
  /** Keyed by the `startIndex` of the node whose keyword was blanked. */
  readonly restoredKeywords: ReadonlyMap<number, RestoredKeyword>;
  /** Emit the declarations among `node`'s children; does nothing beyond `maxDepth`. */
  readonly walkChildren: (
    node: SyntaxNode,
    depth: number,
    scopePath: readonly string[],
    inherited?: Inherited,
  ) => void;
}

/** One non-trivia child of a walked node, with the leading trivia and scope that apply to it. */
export interface DeclSite {
  readonly siblings: readonly SyntaxNode[];
  readonly index: number;
  /** The child as it sits in its parent, including an export, decorator, or template wrapper. */
  readonly child: SyntaxNode;
  /** The declaration inside `child`, or `child` itself. */
  readonly target: SyntaxNode;
  readonly depth: number;
  readonly scopePath: readonly string[];
  readonly inherited: Inherited;
  readonly isExported: boolean;
  /** Start of the decorators or attributes directly before `child`. */
  readonly attrStart: { readonly line: number; readonly col: number } | null;
  readonly docStartLine: number | undefined;
}

/** The parts of outlining that differ per language. */
export interface LanguageRules {
  /** Whether `child` only groups declarations that belong to the surrounding scope. Defaults to `TRANSPARENT_WRAPPERS`. */
  readonly isTransparent?: (child: SyntaxNode, parent: SyntaxNode) => boolean;
  /**
   * Emit `site.target` completely. Returns the index of the last sibling it covered, or null to leave the target to the
   * shared declaration path.
   */
  readonly emit?: (ctx: WalkContext, site: DeclSite) => number | null;
  /** Owner spelled in the declaration itself: a Go receiver type or a C# explicit interface. Empty when there is none. */
  readonly ownerOf?: (target: SyntaxNode) => string;
  readonly resolveScope?: (
    target: SyntaxNode,
    scopePath: readonly string[],
    fullName: string,
  ) => { readonly scopePath: readonly string[]; readonly fullName: string };
  readonly bodyInherited?: (site: DeclSite, body: SyntaxNode) => Inherited | undefined;
  /** Walk member lists of a declaration that is not a container type itself. */
  readonly walkMembers?: (ctx: WalkContext, site: DeclSite, name: string) => void;
}

/** Transparent AST wrapper nodes whose children live at the same logical outline depth. */
export const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set([
  "preproc_ifdef",
  "preproc_if",
  "preproc_else",
  "preproc_elif",
  "linkage_specification",
  "declaration_list",
  "ambient_declaration",
  "statement_block",
  "enum_body_declarations",
  "foreign_mod_item",
  "global_statement",
]);

export function qualify(ctx: WalkContext, scopePath: readonly string[], name: string): string {
  const sep = ctx.spec.separator;
  return scopePath.length > 0 ? `${scopePath.join(sep)}${sep}${name}` : name;
}

export type EntrySpan = Pick<OutlineEntry, "startLine" | "endLine" | "startCol" | "endCol">;

export function nodeSpan(node: SyntaxNode): EntrySpan {
  return {
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    ...nodeEndPos(node),
  };
}

/** Pull `baseLine` up to the decorators, attributes, or wrapper that begin the declaration. */
export function effectiveStartLine(site: DeclSite, baseLine: number): number {
  return Math.min(
    baseLine,
    site.attrStart?.line ?? baseLine,
    site.inherited.outerStartLine ?? baseLine,
  );
}

export function siteSpan(site: DeclSite): EntrySpan {
  const span = nodeSpan(site.child);
  return { ...span, startLine: effectiveStartLine(site, span.startLine) };
}

/** Trivia that declarations inside the wrapper `site.child` take over from it. */
export function wrapperInherited(site: DeclSite): Inherited {
  const childStartLine = site.child.startPosition.row + 1;
  return {
    outerStartLine: effectiveStartLine(site, childStartLine),
    ...(site.docStartLine !== undefined
      ? { docStartLine: site.docStartLine, docEndLine: childStartLine }
      : {}),
  };
}

type NameSpan = Pick<OutlineEntry, "nameLine" | "nameCol" | "nameEndCol">;

export function nameSpanOf(info: NameInfo): NameSpan {
  return {
    nameLine: info.nameLine,
    ...(info.nameCol !== undefined ? { nameCol: info.nameCol, nameEndCol: info.nameEndCol } : {}),
  };
}

export interface EntryParts {
  readonly kind: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly signature: string;
  readonly span: EntrySpan;
  readonly nameSpan: NameSpan;
  readonly paramBindings?: ReturnType<typeof collectParamSelfBindings>;
  readonly attrSpans?: OutlineEntry["attrSpans"];
  readonly docStartLine: number | undefined;
  readonly depth: number;
}

export function pushEntry(ctx: WalkContext, parts: EntryParts): void {
  const { span } = parts;
  ctx.out.push({
    kind: parts.kind,
    name: parts.name,
    qualifiedName: parts.qualifiedName,
    signature: parts.signature,
    startLine: span.startLine,
    endLine: span.endLine,
    startCol: span.startCol,
    endCol: span.endCol,
    ...parts.nameSpan,
    ...parts.paramBindings,
    ...(parts.attrSpans ? { attrSpans: parts.attrSpans } : {}),
    ...(parts.docStartLine !== undefined ? { docStartLine: parts.docStartLine } : {}),
    depth: parts.depth,
  });
}
