import type { Node as SyntaxNode } from "web-tree-sitter";
import { namedChildrenOf, nodeNameSpan, textWithoutComments } from "./ast.ts";
import { compactCppScope, unwrapDeclaratorChild, unwrapOperatorCast } from "./cpp-declarators.ts";

/**
 * Normalize C++/C# symbolic operator spellings so `operator+` and `operator +` compare identically,
 * normalize conversion pointer/reference spacing (`operator int *` -> `operator int*`),
 * and keep word operators (`operator bool`, `operator new`) separated by a single space.
 */
export function normalizeOperatorSpelling(s: string): string {
  return s.replace(
    /(^|::|\.)operator(?:[ \t]+(.+)|([^\p{ID_Start}\p{ID_Continue}\s].*))$/iu,
    (_m, prefix: string, spaced: string | undefined, sym: string | undefined) => {
      let rawTail = (spaced ?? sym ?? "")
        .replace(/[ \t]+/g, " ")
        .trim()
        .replace(/^(new|delete)[ \t]+\[\s*\]$/i, "$1[]")
        .replace(/^\([ \t]*\)$/, "()")
        .replace(/^\[[ \t]*\]$/, "[]")
        .replace(/^""[ \t]*([\p{ID_Start}_][\p{ID_Continue}]*)$/u, '""$1');
      const isConversionType = /^[\p{ID_Start}_]|^::/u.test(rawTail);
      if (isConversionType) {
        rawTail = rawTail
          .replace(/[ \t]*::[ \t]*/g, "::")
          .replace(/[ \t]*,[ \t]*/g, ", ")
          .replace(/[ \t]*<[ \t]*/g, "<")
          .replace(/[ \t]*>/g, ">")
          .replace(/[ \t]+([*&])/g, "$1")
          .replace(/([*&])[ \t]+(?=[*&])/g, "$1");
      }
      const sep = /^[\p{ID_Start}_]/u.test(rawTail) ? " " : "";
      return `${prefix}operator${sep}${rawTail}`;
    },
  );
}

/** Normalize language-specific identifier escapes (C# `@id`/`~@id`, Rust `r#id`, JS/TS `\uXXXX`/`\u{X}`) to canonical symbol names. */
export function normalizeIdentifierForSpec(raw: string, specId: string): string {
  if (specId === "c_sharp") return raw.replace(/(^|\.|~)@/g, "$1");
  if (specId === "rust") return raw.replace(/(^|::)r#/g, "$1");
  if (specId === "javascript" || specId === "typescript" || specId === "tsx") {
    if (!raw.includes("\\u")) return raw;
    return raw.replace(
      /\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g,
      (m, braced: string | undefined, hex4: string | undefined) => {
        const cp = Number.parseInt(braced ?? hex4 ?? "", 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      },
    );
  }
  return raw;
}

export interface NameInfo {
  readonly name: string;
  readonly nameLine: number;
  readonly nameCol?: number;
  readonly nameEndCol?: number;
  /** True when `name` was already decoded from a string/template literal and must not be identifier-unescaped again. */
  readonly alreadyNormalized?: boolean;
}

function extractOperatorCastNameInfo(opCast: SyntaxNode): NameInfo {
  const opTok = opCast.children.find(
    (c): c is SyntaxNode => c !== null && !c.isNamed && c.type === "operator",
  );
  const startNode = opTok ?? opCast;
  const startRow = startNode.startPosition.row;
  let fnDecl: SyntaxNode | null = opCast.childForFieldName("declarator");
  while (fnDecl && fnDecl.type !== "abstract_function_declarator") {
    fnDecl =
      fnDecl.childForFieldName("declarator") ??
      namedChildrenOf(fnDecl).find((c) => c.type.startsWith("abstract_")) ??
      null;
  }
  const endPos = fnDecl ? fnDecl.startPosition : opCast.endPosition;
  const raw = textWithoutComments(opCast, fnDecl ? fnDecl.startIndex : opCast.endIndex);
  const name = normalizeOperatorSpelling(raw.replace(/\s+/g, " ").trim());
  return {
    name: name || "operator",
    nameLine: startRow + 1,
    nameCol: startNode.startPosition.column,
    nameEndCol: endPos.row === startRow ? endPos.column : Infinity,
  };
}

/**
 * Build a clean single-line C++ qualified identifier name (`N::C::run`, `C<unsigned long>::f`) from its AST
 * components (stripping comments/newlines without merging adjacent type tokens) and take `nameLine`/`nameCol` from the terminal identifier.
 */
function extractQualifiedIdentifierInfo(qNode: SyntaxNode): NameInfo {
  const opCast = unwrapOperatorCast(qNode);
  if (opCast) {
    const info = extractOperatorCastNameInfo(opCast.cast);
    return {
      name: opCast.scopes.length > 0 ? `${opCast.scopes.join("::")}::${info.name}` : info.name,
      nameLine: info.nameLine,
      nameCol: info.nameCol,
      nameEndCol: info.nameEndCol,
    };
  }
  const parts: string[] = [];
  let cur: SyntaxNode | null = qNode;
  while (cur && cur.type === "qualified_identifier") {
    const scope = cur.childForFieldName("scope");
    parts.push(scope ? compactCppScope(scope) : "");
    cur = cur.childForFieldName("name");
  }
  if (!cur) {
    return {
      name: compactCppScope(qNode),
      ...nodeNameSpan(qNode),
    };
  }
  const rawTerm = textWithoutComments(cur).replace(/\s+/g, " ").trim();
  const termName = cur.type === "operator_name" ? normalizeOperatorSpelling(rawTerm) : rawTerm;
  return {
    name: parts.length > 0 ? `${parts.join("::")}::${termName}` : termName,
    ...nodeNameSpan(cur),
  };
}

/**
 * Decode standard JS/TS string or template literal escape sequences (`\xHH`, `\uHHHH`, `\u{H+}`,
 * `\n`, `\r`, `\t`, `\\`, `\'`, `\"`, `` \` ``, line continuations) without `eval`.
 */
function decodeJsStringLiteralContent(raw: string): string {
  if (!raw.includes("\\")) return raw;
  let out = "";
  const n = raw.length;
  let i = 0;
  while (i < n) {
    if (raw[i] !== "\\" || i + 1 >= n) {
      out += raw[i++];
      continue;
    }
    const next = raw[i + 1];
    if (next === "\r" && raw[i + 2] === "\n") {
      i += 3;
      continue;
    }
    if (next === "\n" || next === "\r" || next === "\u2028" || next === "\u2029") {
      i += 2;
      continue;
    }
    if (next === "x" && i + 4 <= n) {
      const hex = raw.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        continue;
      }
    }
    if (next === "u") {
      if (raw[i + 2] === "{") {
        const close = raw.indexOf("}", i + 3);
        if (close > i + 3) {
          const hex = raw.slice(i + 3, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = Number.parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              out += String.fromCodePoint(cp);
              i = close + 1;
              continue;
            }
          }
        }
      } else if (i + 6 <= n) {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
      }
    }
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "v":
        out += "\v";
        break;
      case "0":
        out += "\0";
        break;
      default:
        out += next;
        break;
    }
    i += 2;
  }
  return out;
}

/**
 * Extract a static property name from a JS/TS property key node (`property_identifier`,
 * `private_property_identifier`, `string`, `template_string`, or `computed_property_name`
 * wrapping a string or substitution-free template literal). Returns `null` for dynamic expressions.
 */
export function extractStaticJsPropertyName(
  keyNode: SyntaxNode,
): { name: string; spanNode: SyntaxNode; fromLiteral: boolean } | null {
  if (keyNode.type === "property_identifier" || keyNode.type === "private_property_identifier") {
    return { name: keyNode.text, spanNode: keyNode, fromLiteral: false };
  }
  if (keyNode.type === "string" && keyNode.text.length >= 2) {
    return {
      name: decodeJsStringLiteralContent(keyNode.text.slice(1, -1)),
      spanNode: keyNode,
      fromLiteral: true,
    };
  }
  if (
    keyNode.type === "template_string" &&
    keyNode.text.length >= 2 &&
    namedChildrenOf(keyNode).every((c) => c.type !== "template_substitution")
  ) {
    return {
      name: decodeJsStringLiteralContent(keyNode.text.slice(1, -1)),
      spanNode: keyNode,
      fromLiteral: true,
    };
  }
  if (keyNode.type === "computed_property_name") {
    const inner = namedChildrenOf(keyNode).find((c) => c.type !== "comment");
    if (!inner) return null;
    if (inner.type === "string" && inner.text.length >= 2) {
      return {
        name: decodeJsStringLiteralContent(inner.text.slice(1, -1)),
        spanNode: inner,
        fromLiteral: true,
      };
    }
    if (
      inner.type === "template_string" &&
      inner.text.length >= 2 &&
      namedChildrenOf(inner).every((c) => c.type !== "template_substitution")
    ) {
      return {
        name: decodeJsStringLiteralContent(inner.text.slice(1, -1)),
        spanNode: inner,
        fromLiteral: true,
      };
    }
  }
  return null;
}

/** Extract the declaring identifier node (and normalized name) across TS, Python, Go, C/C++, C#, Rust, Java AST shapes. */
export function extractNameInfo(node: SyntaxNode): NameInfo {
  const fallbackLine = node.startPosition.row + 1;

  if (node.type === "qualified_identifier") {
    return extractQualifiedIdentifierInfo(node);
  }

  if (
    node.type === "identifier" ||
    node.type === "type_identifier" ||
    node.type === "field_identifier" ||
    node.type === "destructor_name" ||
    node.type === "operator_name"
  ) {
    const cleaned = textWithoutComments(node).replace(/\s+/g, " ").trim();
    return {
      name: node.type === "operator_name" ? normalizeOperatorSpelling(cleaned) : cleaned,
      ...nodeNameSpan(node),
    };
  }

  if (node.type === "object") {
    return { name: "", nameLine: fallbackLine };
  }

  // Rust impl_item: prefer base type name without generic args (e.g. `impl<T> Beta<T>` -> `Beta`,
  // `impl<T> crate :: Beta<T>` -> `crate::Beta`, `impl Trait for Alpha` -> `Alpha`),
  // taking `nameLine`/`nameCol` from the terminal identifier so split paths (`impl crate ::\n Foo`) anchor accurately.
  if (node.type === "impl_item") {
    let typeNode = node.childForFieldName("type");
    while (typeNode && typeNode.type === "generic_type") {
      typeNode = typeNode.childForFieldName("type") ?? namedChildrenOf(typeNode)[0] ?? null;
    }
    if (typeNode) {
      const cleanType = textWithoutComments(typeNode)
        .replace(/\s*::\s*/g, "::")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^(?:self::)+/, "");
      let termNode: SyntaxNode = typeNode;
      while (termNode.type === "scoped_type_identifier" || termNode.type === "scoped_identifier") {
        const next = termNode.childForFieldName("name");
        if (!next) break;
        termNode = next;
      }
      return { name: cleanType, ...nodeNameSpan(termNode) };
    }
  }

  if (node.type === "arrow_function") {
    return { name: "", nameLine: fallbackLine };
  }

  const directOpCast = unwrapOperatorCast(node);
  if (directOpCast) {
    const info = extractOperatorCastNameInfo(directOpCast.cast);
    return {
      name:
        directOpCast.scopes.length > 0
          ? `${directOpCast.scopes.join("::")}::${info.name}`
          : info.name,
      nameLine: info.nameLine,
      nameCol: info.nameCol,
      nameEndCol: info.nameEndCol,
    };
  }

  if (node.type === "type_alias_statement") {
    const left = node.childForFieldName("left") ?? namedChildrenOf(node)[0] ?? null;
    let cur: SyntaxNode | null = left;
    while (cur && cur.type !== "identifier") {
      cur = cur.childForFieldName("name") ?? namedChildrenOf(cur)[0] ?? null;
    }
    if (cur) return { name: cur.text, ...nodeNameSpan(cur) };
  }

  if (node.type === "destructor_declaration") {
    const idNode =
      node.childForFieldName("name") ?? namedChildrenOf(node).find((c) => c.type === "identifier");
    if (idNode) {
      const tilde = node.children.find((c) => c !== null && !c.isNamed && c.type === "~");
      const startNode = tilde ?? idNode;
      const startRow = startNode.startPosition.row;
      return {
        name: `~${idNode.text}`,
        nameLine: startRow + 1,
        nameCol: startNode.startPosition.column,
        nameEndCol: idNode.endPosition.row === startRow ? idNode.endPosition.column : Infinity,
      };
    }
  }

  if (node.type === "operator_declaration" || node.type === "conversion_operator_declaration") {
    const kids = node.children.filter((c): c is SyntaxNode => c !== null && c.type !== "comment");
    const opIdx = kids.findIndex((c) => !c.isNamed && c.type === "operator");
    if (opIdx !== -1) {
      const tokens: string[] = ["operator"];
      let lastTok: SyntaxNode = kids[opIdx];
      for (let k = opIdx + 1; k < kids.length; k++) {
        if (kids[k].type === "parameter_list") break;
        tokens.push(kids[k].text);
        lastTok = kids[k];
      }
      const startRow = kids[opIdx].startPosition.row;
      return {
        name: tokens.join(" "),
        nameLine: startRow + 1,
        nameCol: kids[opIdx].startPosition.column,
        nameEndCol: lastTok.endPosition.row === startRow ? lastTok.endPosition.column : Infinity,
      };
    }
  }

  const byField = node.childForFieldName("name") ?? node.childForFieldName("property");
  if (byField) {
    if (
      byField.type === "nested_identifier" ||
      byField.type === "qualified_name" ||
      byField.type === "scoped_identifier" ||
      byField.type === "member_expression" ||
      byField.type === "nested_namespace_specifier"
    ) {
      const normalized = textWithoutComments(byField)
        .replace(/\s*\.\s*/g, ".")
        .replace(/\s*::\s*/g, "::")
        .replace(/\s+/g, " ")
        .trim();
      let termNode: SyntaxNode = byField;
      while (
        termNode.type === "nested_identifier" ||
        termNode.type === "qualified_name" ||
        termNode.type === "scoped_identifier" ||
        termNode.type === "member_expression" ||
        termNode.type === "nested_namespace_specifier"
      ) {
        const right =
          termNode.childForFieldName("name") ??
          termNode.childForFieldName("property") ??
          namedChildrenOf(termNode)
            .filter(
              (c) =>
                c.type !== "comment" && c.type !== "line_comment" && c.type !== "block_comment",
            )
            .at(-1) ??
          null;
        if (!right) break;
        termNode = right;
      }
      return { name: normalized, ...nodeNameSpan(termNode) };
    }
    if (byField.type === "computed_property_name" || byField.type === "string") {
      const staticKey = extractStaticJsPropertyName(byField);
      if (staticKey?.name) {
        return {
          name: staticKey.name,
          ...nodeNameSpan(staticKey.spanNode),
          alreadyNormalized: staticKey.fromLiteral,
        };
      }
    }
    return { name: byField.text, ...nodeNameSpan(byField) };
  }

  let decl: SyntaxNode | null =
    node.type === "parenthesized_declarator" ||
    node.type === "function_declarator" ||
    node.type === "pointer_declarator" ||
    node.type === "pointer_type_declarator" ||
    node.type === "reference_declarator" ||
    node.type === "array_declarator" ||
    node.type === "init_declarator"
      ? node
      : node.childForFieldName("declarator");
  while (decl) {
    const opCast = unwrapOperatorCast(decl);
    if (opCast) {
      const info = extractOperatorCastNameInfo(opCast.cast);
      return {
        name: opCast.scopes.length > 0 ? `${opCast.scopes.join("::")}::${info.name}` : info.name,
        nameLine: info.nameLine,
        nameCol: info.nameCol,
        nameEndCol: info.nameEndCol,
      };
    }
    if (decl.type === "qualified_identifier") {
      // Member-pointer declarators like `Foo::*const cb` wrap a `pointer_type_declarator` under `qualified_identifier.name`;
      // follow it to the bound identifier `cb` instead of returning `Foo::*const cb`.
      const qInner = unwrapDeclaratorChild(decl);
      if (qInner) {
        decl = qInner;
        continue;
      }
      return extractQualifiedIdentifierInfo(decl);
    }
    if (
      decl.type === "identifier" ||
      decl.type === "type_identifier" ||
      decl.type === "field_identifier" ||
      decl.type === "destructor_name" ||
      decl.type === "operator_name"
    ) {
      const cleaned = textWithoutComments(decl).replace(/\s+/g, " ").trim();
      return {
        name: decl.type === "operator_name" ? normalizeOperatorSpelling(cleaned) : cleaned,
        ...nodeNameSpan(decl),
      };
    }
    const inner = unwrapDeclaratorChild(decl) ?? decl.childForFieldName("name");
    if (inner) {
      decl = inner;
      continue;
    }
    const idChild = namedChildrenOf(decl).find((c) => c.type.endsWith("identifier"));
    if (idChild) return { name: idChild.text, ...nodeNameSpan(idChild) };
    break;
  }

  for (const child of namedChildrenOf(node)) {
    if (child.type === "type_spec" || child.type === "variable_declarator") {
      const n = child.childForFieldName("name");
      if (n) return { name: n.text, ...nodeNameSpan(n) };
    }
    if (child.type.endsWith("identifier")) {
      return { name: child.text, ...nodeNameSpan(child) };
    }
  }
  return { name: "", nameLine: fallbackLine };
}

/** Extract Go receiver base type name (`func (a *Alpha) Save()` -> `Alpha`, `func (g *Gen[T]) Save()` -> `Gen`). */
export function extractGoReceiverType(node: SyntaxNode): string {
  const recv = node.childForFieldName("receiver");
  if (!recv) return "";
  const walkType = (n: SyntaxNode | null): string => {
    if (!n) return "";
    if (n.type === "type_identifier") return n.text;
    if (
      n.type === "pointer_type" ||
      n.type === "parenthesized_type" ||
      n.type === "generic_type" ||
      n.type === "generic_type_instantiation"
    ) {
      const inner =
        n.childForFieldName("type") ?? namedChildrenOf(n).find((c) => c.type !== "comment") ?? null;
      return walkType(inner);
    }
    for (const c of namedChildrenOf(n)) {
      const found = walkType(c);
      if (found) return found;
    }
    return "";
  };
  for (const param of namedChildrenOf(recv)) {
    const typeNode = param.childForFieldName("type") ?? param;
    const found = walkType(typeNode);
    if (found) return found;
  }
  return "";
}

export function splitQualifiedName(
  rawName: string,
  separator: string,
): { shortName: string; fullName: string } {
  if (separator === "::" && rawName.includes("::")) {
    // Keep C++ conversion operators like `operator std::string` intact when splitting outer scopes.
    const opMatch = /(?:^|::)(operator(?:\b|[^A-Za-z0-9_]))/.exec(rawName);
    if (opMatch) {
      const prefix = opMatch[0].startsWith("::") ? opMatch.index + 2 : opMatch.index;
      return { shortName: rawName.slice(prefix), fullName: rawName };
    }
    const idx = rawName.lastIndexOf("::");
    const shortName = rawName.slice(idx + 2) || rawName;
    return { shortName, fullName: rawName };
  }
  return { shortName: rawName, fullName: rawName };
}
