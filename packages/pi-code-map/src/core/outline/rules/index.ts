import { namedChildrenOf, textWithoutComments } from "../ast.ts";
import type { LangId } from "../languages.ts";
import type { LanguageRules } from "../walk-context.ts";
import { cFamilyRules } from "./c-family.ts";
import { goRules } from "./go.ts";
import { jsRules } from "./js.ts";
import { pythonRules } from "./python.ts";

const csharpRules: LanguageRules = {
  /** `void IStore.Save()` belongs to `IStore`. */
  ownerOf: (target) => {
    const specifier = namedChildrenOf(target).find(
      (c) => c.type === "explicit_interface_specifier",
    );
    if (!specifier) return "";
    return textWithoutComments(specifier)
      .replace(/\s*\.\s*/g, ".")
      .replace(/\.$/, "")
      .replace(/(^|\.)@/g, "$1")
      .trim();
  },
};

const rustRules: LanguageRules = {
  /** `impl crate::Foo` is anchored at the crate root and `impl super::Foo` at the parent, whatever `mod` holds them. */
  resolveScope: (target, scopePath, fullName) => {
    if (target.type !== "impl_item") return { scopePath, fullName };
    if (fullName.startsWith("crate::")) return { scopePath: [], fullName };
    let name = fullName;
    let levels = 0;
    while (name.startsWith("super::")) {
      name = name.slice("super::".length);
      levels++;
    }
    return {
      scopePath: scopePath.slice(0, Math.max(0, scopePath.length - levels)),
      fullName: name,
    };
  },
};

const javaRules: LanguageRules = {
  /** Members of an enum constant's class body (`GOOD { public String label() { ... } }`) live under `<Enum>.<CONSTANT>`. */
  emit: (ctx, site) => {
    if (site.target.type !== "enum_constant") return null;
    const children = namedChildrenOf(site.target);
    const body = children.find((c) => c.type === "class_body");
    const name =
      site.target.childForFieldName("name") ?? children.find((c) => c.type === "identifier");
    if (body && name) ctx.walkChildren(body, site.depth + 1, [...site.scopePath, name.text]);
    return site.index;
  },
};

export const LANGUAGE_RULES: Readonly<Record<LangId, LanguageRules>> = {
  javascript: jsRules,
  typescript: jsRules,
  tsx: jsRules,
  python: pythonRules,
  go: goRules,
  cpp: cFamilyRules,
  c: cFamilyRules,
  c_sharp: csharpRules,
  rust: rustRules,
  java: javaRules,
};
