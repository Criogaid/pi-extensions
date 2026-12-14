/** JavaScript regex construction on the shared LF view, used by both grep and replace. */
import { normalizeLineEndings } from "./lines.ts";

/** Escape literal text for the shared LF view or return the original regex source. */
export function regexSource(find: string, literal: boolean): string {
  if (!literal) return find;
  return normalizeLineEndings(find).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Both matcher modes operate on the shared LF view. Replace's and grep's argument checks
 * compile their regexes with it before any file is read.
 */
export function buildRegex(find: string, literal: boolean, flags = ""): RegExp {
  // The engine's SyntaxError already names the pattern and flags it compiled.
  return new RegExp(regexSource(find, literal), flags.includes("g") ? flags : `${flags}g`);
}
