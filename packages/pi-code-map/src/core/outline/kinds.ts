import type { LangSpec } from "./languages.ts";
import type { OutlineEntry } from "./types.ts";

/**
 * Kind shared by every language, by Tree-sitter node type. Node types that are not listed keep their own name, as do the
 * kinds that language rules already resolved.
 */
const KIND_BY_NODE_TYPE: ReadonlyMap<string, string> = new Map([
  ["class_declaration", "class"],
  ["abstract_class_declaration", "class"],
  ["class_definition", "class"],
  ["class_specifier", "class"],
  ["interface_declaration", "interface"],
  ["struct_specifier", "struct"],
  ["struct_declaration", "struct"],
  ["struct_item", "struct"],
  ["union_specifier", "union"],
  ["union_item", "union"],
  ["enum_declaration", "enum"],
  ["enum_specifier", "enum"],
  ["enum_item", "enum"],
  ["record_declaration", "record"],
  ["trait_item", "trait"],
  ["impl_item", "impl"],
  ["annotation_type_declaration", "annotation"],
  ["internal_module", "namespace"],
  ["namespace_definition", "namespace"],
  ["namespace_declaration", "namespace"],
  ["file_scoped_namespace_declaration", "namespace"],
  ["mod_item", "module"],
  ["type_alias_declaration", "type"],
  ["type_alias_statement", "type"],
  ["type_alias", "type"],
  ["type_definition", "type"],
  ["alias_declaration", "type"],
  ["type_item", "type"],
  ["associated_type", "type"],
  ["function_declaration", "function"],
  ["generator_function_declaration", "function"],
  ["function_signature", "function"],
  ["function_expression", "function"],
  ["generator_function", "function"],
  ["arrow_function", "function"],
  ["local_function_statement", "function"],
  ["method_definition", "method"],
  ["method_declaration", "method"],
  ["method_signature", "method"],
  ["abstract_method_signature", "method"],
  ["method_elem", "method"],
  ["annotation_type_element_declaration", "method"],
  ["operator_declaration", "method"],
  ["conversion_operator_declaration", "method"],
  ["constructor_declaration", "constructor"],
  ["compact_constructor_declaration", "constructor"],
  ["destructor_declaration", "destructor"],
  ["public_field_definition", "field"],
  ["field_definition", "field"],
  ["property_declaration", "property"],
  ["delegate_declaration", "delegate"],
  ["const_spec", "const"],
  ["const_item", "const"],
  // The C family only lists plain declarations that bind a constant.
  ["declaration", "const"],
  ["static_item", "static"],
  ["preproc_def", "macro"],
  ["preproc_function_def", "macro"],
]);

/** Node types that stand for both functions and methods; the owner decides. */
const CALLABLE_NODE_TYPES = new Set([
  "function_definition",
  "function_prototype",
  "function_item",
  "function_signature_item",
]);

const TYPE_KINDS = new Set([
  "class",
  "struct",
  "union",
  "interface",
  "trait",
  "impl",
  "enum",
  "record",
  "type",
]);
const SCOPE_KINDS = new Set(["namespace", "module"]);

function callableKind(
  entry: OutlineEntry,
  owners: readonly OutlineEntry[],
  hasOwner: boolean,
): string {
  if (entry.name.startsWith("~")) return "destructor";
  if (!hasOwner) return "function";
  if (owners.length === 0) return entry.kind;
  if (owners.every(({ kind }) => SCOPE_KINDS.has(kind))) return "function";
  if (!owners.every(({ kind }) => TYPE_KINDS.has(kind))) return entry.kind;
  const isCpp = entry.kind === "function_definition" || entry.kind === "function_prototype";
  return isCpp && owners[0].name.replace(/<.*$/s, "") === entry.name ? "constructor" : "method";
}

/**
 * Replace parser node types with kinds shared by every language. A callable whose owner is not in this file, such as
 * `void Store::save() {}` beside a header, may belong to a class or a namespace and keeps its node type.
 */
export function normalizeKinds(entries: readonly OutlineEntry[], spec: LangSpec): OutlineEntry[] {
  const mapped = entries.map((entry): OutlineEntry => {
    const kind = KIND_BY_NODE_TYPE.get(entry.kind);
    if (kind === undefined) return entry;
    return {
      ...entry,
      kind:
        entry.kind === "method_definition" && entry.name === "constructor" ? "constructor" : kind,
    };
  });
  const byQualifiedName = new Map<string, OutlineEntry[]>();
  for (const entry of mapped) {
    if (CALLABLE_NODE_TYPES.has(entry.kind)) continue;
    const same = byQualifiedName.get(entry.qualifiedName);
    if (same) same.push(entry);
    else byQualifiedName.set(entry.qualifiedName, [entry]);
  }
  return mapped.map((entry) => {
    if (!CALLABLE_NODE_TYPES.has(entry.kind)) return entry;
    const suffix = `${spec.separator}${entry.name}`;
    const hasOwner =
      entry.qualifiedName.endsWith(suffix) && entry.qualifiedName.length > suffix.length;
    const owners = hasOwner
      ? (byQualifiedName.get(entry.qualifiedName.slice(0, -suffix.length)) ?? [])
      : [];
    return { ...entry, kind: callableKind(entry, owners, hasOwner) };
  });
}
