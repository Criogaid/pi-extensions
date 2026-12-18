import { createRequire } from "node:module";
import { extname } from "node:path";
import { Language, Parser } from "web-tree-sitter";

export type LangId =
  | "typescript"
  | "tsx"
  | "javascript"
  | "python"
  | "go"
  | "cpp"
  | "c"
  | "c_sharp"
  | "rust"
  | "java";

export interface LangSpec {
  readonly id: LangId;
  readonly wasm: string;
  readonly separator: string;
  readonly containerTypes: ReadonlySet<string>;
  readonly declTypes: ReadonlySet<string>;
}

const TS_CONTAINERS = new Set([
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "internal_module",
  "module",
]);

const TS_DECLS = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_signature",
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "internal_module",
  "module",
  "type_alias_declaration",
  "enum_declaration",
  "method_definition",
  "abstract_method_signature",
  "public_field_definition",
  "field_definition",
  "method_signature",
  "lexical_declaration",
  "variable_declaration",
]);

export const LANG_SPECS: Record<string, LangSpec> = {
  ts: {
    id: "typescript",
    wasm: "tree-sitter-typescript.wasm",
    separator: ".",
    containerTypes: TS_CONTAINERS,
    declTypes: TS_DECLS,
  },
  tsx: {
    id: "tsx",
    wasm: "tree-sitter-tsx.wasm",
    separator: ".",
    containerTypes: TS_CONTAINERS,
    declTypes: TS_DECLS,
  },
  js: {
    id: "javascript",
    wasm: "tree-sitter-javascript.wasm",
    separator: ".",
    containerTypes: TS_CONTAINERS,
    declTypes: TS_DECLS,
  },
  py: {
    id: "python",
    wasm: "tree-sitter-python.wasm",
    separator: ".",
    containerTypes: new Set(["class_definition"]),
    declTypes: new Set(["class_definition", "function_definition", "type_alias_statement"]),
  },
  go: {
    id: "go",
    wasm: "tree-sitter-go.wasm",
    separator: ".",
    containerTypes: new Set([]),
    declTypes: new Set([
      "function_declaration",
      "method_declaration",
      "type_declaration",
      "const_declaration",
    ]),
  },
  cpp: {
    id: "cpp",
    wasm: "tree-sitter-cpp.wasm",
    separator: "::",
    containerTypes: new Set([
      "namespace_definition",
      "class_specifier",
      "struct_specifier",
      "union_specifier",
    ]),
    declTypes: new Set([
      "namespace_definition",
      "class_specifier",
      "struct_specifier",
      "union_specifier",
      "enum_specifier",
      "function_definition",
      "type_definition",
      "alias_declaration",
      "declaration",
      "field_declaration",
      "preproc_def",
      "preproc_function_def",
    ]),
  },
  c: {
    id: "c",
    wasm: "tree-sitter-c.wasm",
    separator: "::",
    containerTypes: new Set(["struct_specifier", "union_specifier"]),
    declTypes: new Set([
      "struct_specifier",
      "union_specifier",
      "enum_specifier",
      "function_definition",
      "type_definition",
      "declaration",
      "field_declaration",
      "preproc_def",
      "preproc_function_def",
    ]),
  },
  cs: {
    id: "c_sharp",
    wasm: "tree-sitter-c_sharp.wasm",
    separator: ".",
    containerTypes: new Set([
      "namespace_declaration",
      "file_scoped_namespace_declaration",
      "class_declaration",
      "struct_declaration",
      "interface_declaration",
      "record_declaration",
    ]),
    declTypes: new Set([
      "namespace_declaration",
      "file_scoped_namespace_declaration",
      "class_declaration",
      "struct_declaration",
      "interface_declaration",
      "record_declaration",
      "enum_declaration",
      "method_declaration",
      "local_function_statement",
      "constructor_declaration",
      "destructor_declaration",
      "operator_declaration",
      "conversion_operator_declaration",
      "property_declaration",
      "delegate_declaration",
    ]),
  },
  rs: {
    id: "rust",
    wasm: "tree-sitter-rust.wasm",
    separator: "::",
    containerTypes: new Set(["mod_item", "impl_item", "trait_item"]),
    declTypes: new Set([
      "mod_item",
      "struct_item",
      "union_item",
      "enum_item",
      "trait_item",
      "impl_item",
      "function_item",
      "function_signature_item",
      "associated_type",
      "type_item",
      "const_item",
      "static_item",
    ]),
  },
  java: {
    id: "java",
    wasm: "tree-sitter-java.wasm",
    separator: ".",
    containerTypes: new Set([
      "class_declaration",
      "interface_declaration",
      "enum_declaration",
      "record_declaration",
      "annotation_type_declaration",
    ]),
    declTypes: new Set([
      "class_declaration",
      "interface_declaration",
      "enum_declaration",
      "record_declaration",
      "annotation_type_declaration",
      "method_declaration",
      "constructor_declaration",
      "compact_constructor_declaration",
      "annotation_type_element_declaration",
    ]),
  },
};

export const EXT_TO_KEY: Record<string, string> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "tsx",
  ".py": "py",
  ".go": "go",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".hxx": "cpp",
  ".h": "cpp",
  ".c": "c",
  ".cs": "cs",
  ".rs": "rs",
  ".java": "java",
};

const require = createRequire(import.meta.url);
let parserInitPromise: Promise<void> | null = null;
const loadedLangs = new Map<string, Promise<Language>>();

export async function getLanguageByWasm(wasm: string): Promise<Language> {
  if (!parserInitPromise) {
    parserInitPromise = Parser.init();
  }
  await parserInitPromise;

  let p = loadedLangs.get(wasm);
  if (!p) {
    const wasmPath = require.resolve(`@repomix/tree-sitter-wasms/out/${wasm}`);
    p = Language.load(wasmPath);
    loadedLangs.set(wasm, p);
  }
  return p;
}

export async function getLanguage(spec: LangSpec): Promise<Language> {
  return getLanguageByWasm(spec.wasm);
}

export function normalizeOutlineExt(filePath: string): string {
  const raw = extname(filePath);
  // Uppercase `.C` is a standard C++ source suffix (distinct from lowercase `.c`).
  return raw === ".C" ? ".cpp" : raw.toLowerCase();
}

export function isOutlineSupportedPath(filePath: string): boolean {
  const ext = normalizeOutlineExt(filePath);
  return ext === ".md" || ext === ".mdx" || ext in EXT_TO_KEY;
}
