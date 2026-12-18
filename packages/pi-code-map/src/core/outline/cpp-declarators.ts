import type { Node as SyntaxNode } from "web-tree-sitter";
import { namedChildrenOf, textWithoutComments } from "./ast.ts";

export function compactCppScope(scopeNode: SyntaxNode): string {
  return textWithoutComments(scopeNode)
    .replace(/\s*::\s*/g, "::")
    .replace(/\s+/g, " ")
    .trim();
}

/** Peel qualified scopes off a conversion operator such as `A::B::operator bool`; null when `node` is not one. */
export function unwrapOperatorCast(
  node: SyntaxNode,
): { scopes: string[]; cast: SyntaxNode } | null {
  const scopes: string[] = [];
  let cur: SyntaxNode | null = node;
  while (cur && cur.type === "qualified_identifier") {
    const scope = cur.childForFieldName("scope");
    if (scope) {
      scopes.push(compactCppScope(scope));
    }
    cur = cur.childForFieldName("name");
  }
  return cur?.type === "operator_cast" ? { scopes, cast: cur } : null;
}

export function unwrapDeclaratorChild(node: SyntaxNode): SyntaxNode | null {
  if (node.type === "qualified_identifier") {
    const qName = node.childForFieldName("name");
    if (
      qName &&
      (qName.type === "pointer_type_declarator" ||
        qName.type === "pointer_declarator" ||
        qName.type === "reference_declarator")
    ) {
      return qName;
    }
    return null;
  }
  const byField = node.childForFieldName("declarator");
  if (byField) return byField;
  if (node.type === "parenthesized_declarator" || node.type === "reference_declarator") {
    return (
      namedChildrenOf(node).find((c) => c.type !== "type_qualifier" && c.type !== "comment") ?? null
    );
  }
  return null;
}

interface CppDeclaratorAnalysis {
  readonly hasInit: boolean;
  /** Nearest non-parenthesized declarator operator wrapping the leaf identifier. */
  readonly nearestOp: SyntaxNode | null;
  /** Nearest non-array, non-parenthesized operator (for const-pointer vs const-scalar binding check). */
  readonly nearestNonArrayOp: SyntaxNode | null;
  /** Innermost `function_declarator` directly binding the declared identifier (for `int (*factory(int factory))(int)`). */
  readonly ownFunctionDeclarator: SyntaxNode | null;
}

/**
 * Walk a C/C++ declarator chain down to its leaf binding identifier (right-left spiral rule),
 * transparently skipping `parenthesized_declarator` and comments, so we know whether the bound symbol
 * itself is a function prototype, a pointer/member-pointer variable, a const pointer, or a scalar const.
 */
export function analyzeCppDeclarator(node: SyntaxNode): CppDeclaratorAnalysis {
  let hasInit = false;
  let nearestOp: SyntaxNode | null = null;
  let nearestNonArrayOp: SyntaxNode | null = null;
  let cur: SyntaxNode | null = node;

  while (cur) {
    if (
      cur.type === "identifier" ||
      cur.type === "type_identifier" ||
      cur.type === "field_identifier" ||
      cur.type === "destructor_name" ||
      cur.type === "operator_name"
    ) {
      break;
    }
    if (cur.type === "init_declarator") {
      hasInit = true;
      cur = cur.childForFieldName("declarator");
      continue;
    }
    if (cur.type === "parenthesized_declarator") {
      cur = unwrapDeclaratorChild(cur);
      continue;
    }
    if (cur.type === "qualified_identifier") {
      const inner = unwrapDeclaratorChild(cur);
      if (!inner) break; // plain `Foo::save` leaf identifier
      cur = inner;
      continue;
    }
    if (
      cur.type === "function_declarator" ||
      cur.type === "pointer_declarator" ||
      cur.type === "pointer_type_declarator" ||
      cur.type === "reference_declarator" ||
      cur.type === "abstract_pointer_declarator" ||
      cur.type === "array_declarator"
    ) {
      nearestOp = cur;
      if (cur.type !== "array_declarator") {
        nearestNonArrayOp = cur;
      }
      cur = unwrapDeclaratorChild(cur);
      continue;
    }
    break;
  }

  return {
    hasInit,
    nearestOp,
    nearestNonArrayOp,
    ownFunctionDeclarator: nearestOp?.type === "function_declarator" ? nearestOp : null,
  };
}

export function isConstCppBinding(declNode: SyntaxNode, declarationNode: SyntaxNode): boolean {
  const topQuals = namedChildrenOf(declarationNode).filter((c) => c.type === "type_qualifier");
  // In C++, declaration-level `constexpr` always makes the declared object itself top-level const (even pointers).
  if (topQuals.some((c) => c.text === "constexpr")) {
    return true;
  }
  const analysis = analyzeCppDeclarator(declNode);
  const op = analysis.nearestNonArrayOp;
  if (
    op &&
    (op.type === "pointer_declarator" ||
      op.type === "pointer_type_declarator" ||
      op.type === "reference_declarator" ||
      op.type === "abstract_pointer_declarator")
  ) {
    // For pointer/reference objects (`const int *mut;` vs `int *const fixed = 0;`),
    // only a `const`/`constexpr` qualifier on the pointer binding itself makes the binding constant.
    return namedChildrenOf(op).some(
      (c) => c.type === "type_qualifier" && (c.text === "const" || c.text === "constexpr"),
    );
  }
  return topQuals.some((c) => c.text === "const");
}

/**
 * Return true for direct C/C++ function or method prototypes (`int worker(int);`, `int &get();`,
 * `int (*factory())(int);`, `int (*factory(int))[4];`, `virtual void run() = 0;`), and FALSE for
 * variables/pointer/member-pointer bindings (`int ((*cb))(int);`, `int (Foo::*cb)(int);`, `int (*const table)(int) = 0;`).
 */
export function isDirectFunctionPrototype(node: SyntaxNode): boolean {
  if (unwrapOperatorCast(node) !== null) return true;
  const analysis = analyzeCppDeclarator(node);
  return !analysis.hasInit && analysis.ownFunctionDeclarator !== null;
}
