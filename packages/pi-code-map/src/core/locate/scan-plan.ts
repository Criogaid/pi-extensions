import { buildDottedIRegex } from "./case-fold.ts";
import { buildJsUnicodeEscapeScanRegex } from "./js-escapes.ts";
import {
  buildOperatorFlexPattern,
  CS_DTOR_NOT_PART_CLASS,
  CS_DTOR_RE,
  escapeRegex,
  ownerIdentifier,
  terminalIdentifier,
} from "./query.ts";

export interface ScanPlan {
  readonly literals: readonly string[];
  readonly regexes: readonly string[];
}

/** Operators spelled over a Phase-2 splice (`operat\\\nor int()`) end a line with a prefix of the keyword and `\`. */
const SPLICED_OPERATOR = "\\bo(?:p(?:e(?:r(?:a(?:t(?:or?)?)?)?)?)?)?\\\\\\r?$";

/** The first of the longest whitespace-delimited words. */
function longestWord(text: string): string | undefined {
  return text
    .split(/\s+/)
    .reduce<string | undefined>(
      (best, word) => (word.length > (best?.length ?? 0) ? word : best),
      undefined,
    );
}

/** Drop the trailing negative lookahead, which Rust regex lacks; exact filtering happens in JS. */
function withoutLookahead(pattern: string): string {
  const idx = pattern.indexOf("(?!");
  return idx === -1 ? pattern : pattern.slice(0, idx);
}

export function buildScanPlan(queries: readonly string[]): ScanPlan {
  const literals = new Set<string>();
  const regexes = new Set<string>();
  const addLiteral = (text: string) => {
    // Files are scanned line by line, so a query with line breaks is found through one of its words.
    const line = /[\r\n]/.test(text) ? longestWord(text) : text;
    if (line === undefined) return;
    const dottedRx = buildDottedIRegex(line);
    if (dottedRx) regexes.add(dottedRx);
    else literals.add(line);
  };
  /** Returns whether the name is an operator. */
  const addName = (name: string): boolean => {
    const operator = buildOperatorFlexPattern(name);
    if (operator) {
      regexes.add(`\\b${withoutLookahead(operator)}`);
      // Also admit multiline declarations (`operator\n+(...)`).
      regexes.add("\\boperator\\b");
      return true;
    }
    addLiteral(name);
    // Admit C# verbatim destructors (`~@C`, `~@Ç`, `~@A\u0301`) when searching canonical `~C` / `~Ç` / `~A\u0301`.
    const dtor = CS_DTOR_RE.exec(name);
    if (dtor) regexes.add(`~@?${escapeRegex(dtor[1])}(?:${CS_DTOR_NOT_PART_CLASS}|$)`);
    return false;
  };

  for (const q of queries) {
    if (q.includes("\0")) continue;
    if (addName(q)) {
      regexes.add(SPLICED_OPERATOR);
    } else if (/\S\s+\S/.test(q)) {
      // For multi-word queries (e.g. multiline Markdown Setext headings like `Getting\nStarted`),
      // admit candidates via the longest whitespace-delimited token and confirm against the outline.
      const anchor = longestWord(q);
      if (anchor) addLiteral(anchor);
    }
    const term = terminalIdentifier(q);
    if (term !== q) addName(term);
    const termJsEscRx = buildJsUnicodeEscapeScanRegex(term);
    if (termJsEscRx) regexes.add(termJsEscRx);
    if (term.toLowerCase() === "default") {
      // Admit anonymous CommonJS default exports (`module.exports = ...`, including multiline `module.exports\n= class {}`).
      addLiteral("exports");
    }
    const owner = ownerIdentifier(q);
    if (owner) {
      if (owner.length >= 2) {
        addLiteral(owner);
      } else if (!/[\r\n]/.test(owner)) {
        // For single-character owners (e.g. `A.save`), match owner declarations with arbitrary whitespace,
        // line breaks (`class\nA`), C#/Rust escapes (`class @C`, `mod r#m`), or Go receivers (`(a *A)`).
        const escOwner = escapeRegex(owner);
        regexes.add(
          `\\b(?:class|struct|interface|impl|type|enum|trait|namespace|module|mod)[ \\t]+(?:@|r#)?${escOwner}\\b`,
        );
        regexes.add(`^[ \\t]*(?:@|r#)?${escOwner}\\b`);
        regexes.add(`(?:\\*|[ \\t])${escOwner}\\)`);
      }
    }
  }
  return { literals: [...literals], regexes: [...regexes] };
}
