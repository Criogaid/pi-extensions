import type { Node as SyntaxNode } from "web-tree-sitter";
import { namedChildrenOf, nodeNameSpan, unwrapJsParens } from "./ast.ts";
import { analyzeCppDeclarator } from "./cpp-declarators.ts";
import { extractNameInfo, normalizeIdentifierForSpec } from "./names.ts";

export function collectPatternIdentifiers(node: SyntaxNode, out: SyntaxNode[]): void {
  if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") {
    out.push(node);
    return;
  }
  if (node.type === "pair_pattern") {
    const val = node.childForFieldName("value");
    if (val) collectPatternIdentifiers(val, out);
    return;
  }
  if (node.type === "assignment_pattern" || node.type === "object_assignment_pattern") {
    const left = node.childForFieldName("left");
    if (left) collectPatternIdentifiers(left, out);
    return;
  }
  if (
    node.type === "object_pattern" ||
    node.type === "array_pattern" ||
    node.type === "rest_pattern"
  ) {
    for (const c of namedChildrenOf(node)) {
      collectPatternIdentifiers(c, out);
    }
  }
}

function findParametersNode(target: SyntaxNode): SyntaxNode | null {
  const direct = target.childForFieldName("parameters") ?? target.childForFieldName("parameter");
  if (direct) {
    // For nested C/C++ declarators (e.g. `int (*factory(int factory))(int);`), prefer the innermost
    // function_declarator directly binding the declared identifier over the outer return-type parameter list.
    if (target.type === "function_declarator") {
      const own = analyzeCppDeclarator(target).ownFunctionDeclarator;
      if (own) return own.childForFieldName("parameters");
    }
    return direct;
  }
  const rawVal = target.childForFieldName("value");
  const valNode = rawVal ? unwrapJsParens(rawVal) : null;
  const valParams =
    valNode?.childForFieldName("parameters") ?? valNode?.childForFieldName("parameter");
  if (valParams) return valParams;
  const decl =
    target.type === "function_declarator" ||
    target.type === "pointer_declarator" ||
    target.type === "reference_declarator" ||
    target.type === "parenthesized_declarator" ||
    target.type === "array_declarator" ||
    target.type === "init_declarator"
      ? target
      : target.childForFieldName("declarator");
  if (!decl) return null;
  const ownFn = analyzeCppDeclarator(decl).ownFunctionDeclarator;
  return ownFn ? ownFn.childForFieldName("parameters") : null;
}

function collectRustPatternIds(node: SyntaxNode, out: SyntaxNode[]): void {
  if (node.type === "identifier") {
    out.push(node);
    return;
  }
  if (
    node.type === "captured_pattern" ||
    node.type === "mut_pattern" ||
    node.type === "ref_pattern" ||
    node.type === "reference_pattern" ||
    node.type === "parenthesized_pattern" ||
    node.type === "box_pattern" ||
    node.type === "or_pattern"
  ) {
    for (const c of namedChildrenOf(node)) collectRustPatternIds(c, out);
    return;
  }
  if (node.type === "tuple_pattern" || node.type === "slice_pattern") {
    for (const c of namedChildrenOf(node)) collectRustPatternIds(c, out);
    return;
  }
  if (node.type === "struct_pattern" || node.type === "tuple_struct_pattern") {
    for (const c of namedChildrenOf(node)) {
      if (c.type === "field_pattern") {
        const pat = c.childForFieldName("pattern") ?? c.childForFieldName("name");
        if (pat) collectRustPatternIds(pat, out);
      } else if (c.type !== "type_identifier" && c.type !== "scoped_type_identifier") {
        collectRustPatternIds(c, out);
      }
    }
  }
}

/**
 * Find AST parameter **binding identifiers** (and named function/class expression bindings on `variable_declarator`
 * initializers like `const work = function work() {}`) whose name matches the enclosing declaration's short name,
 * keyed by 1-based line number, without touching default-value expressions or parameter type annotations.
 */
export function collectParamSelfBindings(
  target: SyntaxNode,
  shortName: string,
  specId: string,
): {
  readonly paramSelfBindingSpans?: Readonly<
    Record<number, ReadonlyArray<readonly [number, number]>>
  >;
} {
  if (!shortName) return {};
  const targetLower = normalizeIdentifierForSpec(shortName, specId).toLowerCase();
  const spans: Record<number, Array<readonly [number, number]>> = {};
  const recordLine = (ln: number, col?: number, endCol?: number) => {
    if (col !== undefined && endCol !== undefined) {
      spans[ln] ??= [];
      spans[ln].push([col, endCol]);
    }
  };
  const record = (n: SyntaxNode | null) => {
    if (!n) return;
    if (normalizeIdentifierForSpec(n.text, specId).toLowerCase() === targetLower) {
      const sp = nodeNameSpan(n);
      recordLine(sp.nameLine, sp.nameCol, sp.nameEndCol);
    }
  };

  // Named function/generator/class initializers on variable or class-field declarations
  // (`const work = function work() {}`, `class C { work = function work() {}; }`) introduce local bindings, not calls.
  const rawVal = target.childForFieldName("value");
  const valNode = rawVal ? unwrapJsParens(rawVal) : null;
  if (
    valNode &&
    (valNode.type === "function_expression" ||
      valNode.type === "generator_function" ||
      valNode.type === "class")
  ) {
    record(valNode.childForFieldName("name"));
  }

  // Record matching type-parameter declarations (`function work<work>() {}`, `class work<work> {}`, `const f = <work>() => {}`).
  for (const tpHost of [target, valNode]) {
    const typeParams = tpHost?.childForFieldName("type_parameters");
    if (!typeParams) continue;
    for (const tp of namedChildrenOf(typeParams)) {
      if (tp.type === "comment" || tp.type === "line_comment" || tp.type === "block_comment")
        continue;
      if (tp.type === "type_identifier" || tp.type === "identifier") {
        record(tp);
      } else {
        const tpNames = tp
          .childrenForFieldName("name")
          .filter((c): c is SyntaxNode => c !== null && c.isNamed);
        if (tpNames.length > 0) {
          for (const tpName of tpNames) record(tpName);
        } else {
          const fallback =
            namedChildrenOf(tp).find(
              (c) => c.type === "type_identifier" || c.type === "identifier",
            ) ?? null;
          record(fallback);
        }
      }
    }
  }

  const collectFromParamList = (listNode: SyntaxNode | null) => {
    if (!listNode) return;
    // Unparenthesized JS/TS arrow function (`const work = work => 0`): `parameter` is the identifier node itself.
    if (listNode.type === "identifier") {
      record(listNode);
      return;
    }
    for (const p of namedChildrenOf(listNode)) {
      if (p.type === "comment" || p.type === "line_comment" || p.type === "block_comment") continue;
      if (p.type === "identifier") {
        record(p);
        continue;
      }
      if (p.type === "default_parameter" || p.type === "typed_default_parameter") {
        record(p.childForFieldName("name"));
        continue;
      }
      if (p.type === "typed_parameter") {
        const first = namedChildrenOf(p)[0];
        if (first) {
          if (first.type === "identifier") {
            record(first);
          } else if (
            first.type === "list_splat_pattern" ||
            first.type === "dictionary_splat_pattern"
          ) {
            const id = namedChildrenOf(first).find((c) => c.type === "identifier") ?? null;
            record(id);
          }
        }
        continue;
      }
      if (p.type === "list_splat_pattern" || p.type === "dictionary_splat_pattern") {
        record(namedChildrenOf(p).find((c) => c.type === "identifier") ?? null);
        continue;
      }
      if (p.type === "required_parameter" || p.type === "optional_parameter") {
        const pat = p.childForFieldName("pattern");
        if (pat) {
          const ids: SyntaxNode[] = [];
          collectPatternIdentifiers(pat, ids);
          for (const id of ids) record(id);
        }
        continue;
      }
      if (
        p.type === "rest_pattern" ||
        p.type === "assignment_pattern" ||
        p.type === "object_pattern" ||
        p.type === "array_pattern"
      ) {
        const ids: SyntaxNode[] = [];
        collectPatternIdentifiers(p, ids);
        for (const id of ids) record(id);
        continue;
      }
      if (
        p.type === "parameter_declaration" ||
        p.type === "optional_parameter_declaration" ||
        p.type === "variadic_parameter_declaration"
      ) {
        const goNames = p
          .childrenForFieldName("name")
          .filter((c): c is SyntaxNode => c !== null && c.isNamed);
        if (goNames.length > 0) {
          for (const gn of goNames) record(gn);
        } else {
          const decl = p.childForFieldName("declarator");
          if (decl) {
            const info = extractNameInfo(decl);
            if (
              info.name &&
              normalizeIdentifierForSpec(info.name, specId).toLowerCase() === targetLower
            ) {
              recordLine(info.nameLine, info.nameCol, info.nameEndCol);
            }
          }
        }
        continue;
      }
      if (p.type === "parameter") {
        const pat = p.childForFieldName("pattern");
        if (pat) {
          const ids: SyntaxNode[] = [];
          collectRustPatternIds(pat, ids);
          for (const id of ids) record(id);
        } else {
          record(p.childForFieldName("name"));
        }
        continue;
      }
      if (p.type === "formal_parameter" || p.type === "spread_parameter") {
        const nameNode = p.childForFieldName("name");
        if (nameNode) {
          record(nameNode);
        } else {
          const vdi = namedChildrenOf(p).find(
            (c) => c.type === "variable_declarator" || c.type === "variable_declarator_id",
          );
          if (vdi)
            record(
              vdi.childForFieldName("name") ??
                namedChildrenOf(vdi).find((c) => c.type === "identifier") ??
                null,
            );
        }
      }
    }
  };

  collectFromParamList(findParametersNode(target));
  if (specId === "go") {
    // Go method receivers (`func (work S) work() {}`, `func (x S[work]) work() {}`) and named results
    // (`func work() (work int) {}`) declare local bindings, not calls.
    const recvList = target.childForFieldName("receiver");
    collectFromParamList(recvList);
    if (recvList) {
      for (const p of namedChildrenOf(recvList)) {
        if (p.type !== "parameter_declaration") continue;
        let recvType = p.childForFieldName("type");
        while (
          recvType &&
          (recvType.type === "pointer_type" || recvType.type === "parenthesized_type")
        ) {
          recvType = namedChildrenOf(recvType).find((c) => c.type !== "comment") ?? null;
        }
        if (
          recvType &&
          (recvType.type === "generic_type" || recvType.type === "type_instantiation_expression")
        ) {
          const typeArgs = recvType.childForFieldName("type_arguments");
          if (typeArgs) {
            for (const arg of namedChildrenOf(typeArgs)) {
              const idNode =
                arg.type === "type_elem"
                  ? (namedChildrenOf(arg).find(
                      (c) => c.type === "type_identifier" || c.type === "identifier",
                    ) ?? null)
                  : arg.type === "type_identifier" || arg.type === "identifier"
                    ? arg
                    : null;
              record(idNode);
            }
          }
        }
      }
    }
    const resNode = target.childForFieldName("result");
    if (resNode && resNode.type === "parameter_list") {
      collectFromParamList(resNode);
    }
  }

  return Object.keys(spans).length > 0 ? { paramSelfBindingSpans: spans } : {};
}
