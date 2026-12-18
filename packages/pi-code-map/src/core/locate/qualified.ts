import { normalizeOutlineExt } from "../outline/languages.ts";
import { CS_IDENTIFIER_END, escapeRegex } from "./query.ts";

/** Languages whose qualified references can be spelled differently from the query (`Repo?.save`, `api :: make`). */
export type QualifiedLanguage = "rust" | "cpp" | "csharp" | "js";

/** Global patterns for the exact-case and the case-insensitive spelling. */
export interface PatternPair {
  readonly exact: RegExp;
  readonly ci: RegExp;
}

const LANGUAGE_BY_EXT: Readonly<Record<string, QualifiedLanguage | undefined>> = {
  ".rs": "rust",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".hxx": "cpp",
  ".h": "cpp",
  ".ixx": "cpp",
  ".cppm": "cpp",
  ".ccm": "cpp",
  ".cxxm": "cpp",
  ".c++m": "cpp",
  ".ts": "js",
  ".mts": "js",
  ".cts": "js",
  ".tsx": "js",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "js",
};

export function qualifiedLanguageOf(path: string): QualifiedLanguage | null {
  return LANGUAGE_BY_EXT[normalizeOutlineExt(path)] ?? null;
}

const ID_START = "(?<![\\p{ID_Continue}$])";
const ID_END = "(?![\\p{ID_Continue}$])";

export function patternPair(source: string): PatternPair {
  return { exact: new RegExp(source, "gu"), ci: new RegExp(source, "giu") };
}

/** `S::r#match`, `S :: r#match`. */
function rustPattern(query: string): string | null {
  const parts = query.split("::").map((p) => p.replace(/^r#/, ""));
  if (parts.length < 2 || !parts.every((p) => /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(p)))
    return null;
  return `${ID_START}${parts.map((p) => `(?:r#)?${escapeRegex(p)}`).join("\\s*::\\s*")}${ID_END}`;
}

/** `api :: make`, `C::~C`. Template arguments are blanked in the probed text (`stripCppBalancedTemplateArgs`). */
function cppPattern(query: string): string | null {
  const parts = query.split("::");
  const owners = parts.slice(0, -1);
  const isName = (p: string) => /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(p);
  if (
    owners.length === 0 ||
    !owners.every(isName) ||
    !isName(parts[parts.length - 1].replace(/^~/, ""))
  )
    return null;
  return `${ID_START}${parts.map(escapeRegex).join("\\s*::\\s*")}${ID_END}`;
}

/** `@C.@Run`, `C?.@Run`, `C . @Run`. */
function csharpPattern(query: string): string | null {
  const parts = query.split(".").map((p) => p.replace(/^(~?)@/, "$1"));
  if (
    parts.length < 2 ||
    !parts.every((p) => /^~?[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}\p{Cf}]*$/u.test(p))
  ) {
    return null;
  }
  const names = parts.map((p) =>
    p.startsWith("~") ? `~@?${escapeRegex(p.slice(1))}` : `@?${escapeRegex(p)}`,
  );
  return `${ID_START}${names.join("\\s*\\??\\.\\s*")}${CS_IDENTIFIER_END}`;
}

/** Dotted (`Api.sync`, `Api?.sync`) and static bracket (`Api['sync']`, `Api?.["sync"]`, ``Api[`sync`]``) access. */
function jsPattern(query: string): string | null {
  const [root, ...members] = query.split(".");
  if (
    members.length === 0 ||
    !/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(root) ||
    !members.every((p) => /^#?[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(p))
  ) {
    return null;
  }
  const access = members.map((member) => {
    const name = escapeRegex(member);
    const dotted = `\\s*\\??\\.\\s*${name}${ID_END}`;
    if (member.startsWith("#")) return dotted;
    return `(?:${dotted}|\\s*(?:\\?\\.\\s*)?\\[\\s*(?:'${name}'|"${name}"|\`${name}\`)\\s*\\])`;
  });
  return `${ID_START}${escapeRegex(root)}${access.join("")}`;
}

export type QualifiedPatterns = Readonly<Record<QualifiedLanguage, PatternPair | null>>;

export function buildQualifiedPatterns(query: string): QualifiedPatterns {
  const pair = (source: string | null) => (source === null ? null : patternPair(source));
  return {
    rust: pair(rustPattern(query)),
    cpp: pair(cppPattern(query)),
    csharp: pair(csharpPattern(query)),
    js: pair(jsPattern(query)),
  };
}
