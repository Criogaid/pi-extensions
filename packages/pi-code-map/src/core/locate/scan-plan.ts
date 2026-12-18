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

export function buildScanPlan(queries: readonly string[]): ScanPlan {
  const literals = new Set<string>();
  const regexes = new Set<string>();
  const addSingleLineRegex = (rx: string) => {
    regexes.add(rx);
  };
  const addSingleLineLiteral = (s: string) => {
    if (/[\r\n]/.test(s)) {
      const parts = s.split(/\s+/).filter((w) => w.length > 0);
      if (parts.length > 0) {
        const anchor = parts.reduce(
          (best, cur) => (cur.length > best.length ? cur : best),
          parts[0],
        );
        addSingleLineLiteral(anchor);
      }
      return;
    }
    const dottedRx = buildDottedIRegex(s);
    if (dottedRx) {
      addSingleLineRegex(dottedRx);
      return;
    }
    literals.add(s);
  };

  for (const q of queries) {
    if (q.includes("\0")) continue;
    const qOpRe = buildOperatorFlexPattern(q);
    const stripTrailingLookahead = (pat: string): string => {
      const idx = pat.indexOf("(?!");
      return idx === -1 ? pat : pat.slice(0, idx);
    };
    if (qOpRe) {
      // Strip JS-only trailing negative lookahead (`(?!...)`) unsupported by Rust regex
      // when sending patterns to ripgrep; exact filtering happens in JS.
      const rgSafeOp = stripTrailingLookahead(qOpRe);
      addSingleLineRegex(`\\b${rgSafeOp}`);
      // Also admit multiline declarations (`operator\n+(...)`) and Phase-2 spliced spellings (`operat\\\nor int()`).
      addSingleLineRegex("\\boperator\\b");
      addSingleLineRegex("\\bo(?:p(?:e(?:r(?:a(?:t(?:or?)?)?)?)?)?)?\\\\\\r?$");
    } else {
      addSingleLineLiteral(q);
      // Admit C# verbatim destructors (`~@C`, `~@Ç`, `~@A\u0301`) when searching canonical `~C` / `~Ç` / `~A\u0301`.
      const qDtor = CS_DTOR_RE.exec(q);
      if (qDtor) addSingleLineRegex(`~@?${escapeRegex(qDtor[1])}(?:${CS_DTOR_NOT_PART_CLASS}|$)`);
      // For multi-word queries (e.g. multiline Markdown Setext headings like `Getting\nStarted`),
      // admit candidates via the longest whitespace-delimited token and confirm against the outline.
      if (/\s/.test(q)) {
        const parts = q.split(/\s+/).filter((w) => w.length > 0);
        if (parts.length > 1) {
          const anchor = parts.reduce(
            (best, cur) => (cur.length > best.length ? cur : best),
            parts[0],
          );
          addSingleLineLiteral(anchor);
        }
      }
    }
    const term = terminalIdentifier(q);
    if (term !== q) {
      const termOpRe = buildOperatorFlexPattern(term);
      if (termOpRe) {
        const rgSafeOp = stripTrailingLookahead(termOpRe);
        addSingleLineRegex(`\\b${rgSafeOp}`);
        addSingleLineRegex("\\boperator\\b");
      } else {
        addSingleLineLiteral(term);
        const termDtor = CS_DTOR_RE.exec(term);
        if (termDtor)
          addSingleLineRegex(`~@?${escapeRegex(termDtor[1])}(?:${CS_DTOR_NOT_PART_CLASS}|$)`);
      }
    }
    const termJsEscRx = buildJsUnicodeEscapeScanRegex(term);
    if (termJsEscRx) addSingleLineRegex(termJsEscRx);
    if (term.toLowerCase() === "default") {
      // Admit anonymous CommonJS default exports (`module.exports = ...`, including multiline `module.exports\n= class {}`).
      addSingleLineLiteral("exports");
    }
    const owner = ownerIdentifier(q);
    if (owner) {
      if (owner.length >= 2) {
        addSingleLineLiteral(owner);
      } else if (!/[\r\n]/.test(owner)) {
        // For single-character owners (e.g. `A.save`), match owner declarations with arbitrary whitespace,
        // line breaks (`class\nA`), C#/Rust escapes (`class @C`, `mod r#m`), or Go receivers (`(a *A)`).
        const escOwner = escapeRegex(owner);
        addSingleLineRegex(
          `\\b(?:class|struct|interface|impl|type|enum|trait|namespace|module|mod)[ \\t]+(?:@|r#)?${escOwner}\\b`,
        );
        addSingleLineRegex(`^[ \\t]*(?:@|r#)?${escOwner}\\b`);
        addSingleLineRegex(`(?:\\*|[ \\t])${escOwner}\\)`);
      }
    }
  }
  return { literals: [...literals], regexes: [...regexes] };
}
