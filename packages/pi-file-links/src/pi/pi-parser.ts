// Adapted from @earendil-works/pi-tui 1.10.0 (packages/tui/src/components/markdown.ts
// and utils.ts, MIT). Pi exports Marked but not its configured parser. Keep link boundaries
// aligned with the host renderer, including links after prices and CJK punctuation.
// parity.test.ts checks the resulting links against Pi's own Markdown component.
import { Marked, type Tokens } from "@earendil-works/pi-tui";
import { requirePiVersion } from "../generated/host-version.ts";

const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;
const CJK_SCRIPTS =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
const CJK_PUNCTUATION = new RegExp(
  "(?:(?=\\p{Punctuation})" + CJK_SCRIPTS.source + "|[，．：；！？（）［］｛｝“”‘’…—])",
  "u",
);

// marked's own type, which pi-tui does not re-export.
interface TokenizerExtension {
  name: string;
  level: "block" | "inline";
  start(source: string): number | undefined;
  tokenizer(source: string): Tokens.Generic | undefined;
}

interface LatexToken extends Tokens.Generic {
  type: "latex" | "latexBlock";
  text: string;
  pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
  let index = source.indexOf(closing, start);
  while (index >= 0 && isEscaped(source, index)) {
    index = source.indexOf(closing, index + closing.length);
  }
  return index;
}

function looksLikePendingDollarMath(source: string): boolean {
  return /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
  let opening = "";
  let closing = "";
  if (source.startsWith("$$")) {
    opening = "$$";
    closing = "$$";
  } else if (source.startsWith("\\(")) {
    opening = "\\(";
    closing = "\\)";
  } else if (source.startsWith("\\[")) {
    opening = "\\[";
    closing = "\\]";
  } else if (source.startsWith("$") && !/^\$\s/.test(source)) {
    opening = "$";
    closing = "$";
  } else {
    return undefined;
  }

  const closingIndex = findClosingDelimiter(source, closing, opening.length);
  if (
    closingIndex >= 0 &&
    opening === "$" &&
    (/\s$/.test(source.slice(opening.length, closingIndex)) ||
      /^\d/.test(source.slice(closingIndex + 1)) ||
      (/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(source.slice(opening.length, closingIndex)) &&
        /^[A-Za-z_][A-Za-z0-9_]*/.test(source.slice(closingIndex + 1))) ||
      source.slice(opening.length, closingIndex).includes("`"))
  ) {
    return undefined;
  }

  if (closingIndex < 0) {
    const pendingSource = source.slice(opening.length);
    if (
      opening.startsWith("\\") ||
      (!/^\d/.test(pendingSource) &&
        !pendingSource.includes("\n") &&
        looksLikePendingDollarMath(pendingSource))
    ) {
      return { type: "latex", raw: source, text: pendingSource, pending: true };
    }
    return undefined;
  }

  const text = source.slice(opening.length, closingIndex);
  if (!text || text.includes("\n")) {
    return undefined;
  }

  const raw = source.slice(0, closingIndex + closing.length);
  return { type: "latex", raw, text };
}

const TABLE_DELIMITER_ROW_REGEX = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

// A GFM table starts with a header row followed by a delimiter row such as "|---|---|" or "| --- |".
// The header needs a "|" only when the delimiter has none: a pipe-free delimiter without a pipe in the
// header is a thematic break, not a table.
function containsTableStart(source: string): boolean {
  const lines = source.split("\n");
  for (let index = 0; index < lines.length - 1; index++) {
    const delimiterRow = lines[index + 1];
    if (
      (delimiterRow.includes("|") || lines[index].includes("|")) &&
      TABLE_DELIMITER_ROW_REGEX.test(delimiterRow)
    ) {
      return true;
    }
  }
  return false;
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
  // Display math never spans a table. Without this check, an unclosed "$$" or "\[" pairs with a later
  // opener or stays pending, swallowing the table. See https://github.com/earendil-works/pi/issues/11159.
  const dollarMatch = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
  if (dollarMatch?.[1] && !containsTableStart(dollarMatch[1])) {
    return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
  }

  const bracketMatch = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
  if (bracketMatch?.[1] && !containsTableStart(bracketMatch[1])) {
    return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
  }

  const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
  if (pendingBracket?.[1] && !containsTableStart(pendingBracket[1])) {
    return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1], pending: true };
  }
  const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
  if (
    pendingDollar?.[1] &&
    looksLikePendingDollarMath(pendingDollar[1]) &&
    !containsTableStart(pendingDollar[1])
  ) {
    return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
  }
  return undefined;
}

const LATEX_MARKDOWN_EXTENSIONS: readonly TokenizerExtension[] = [
  {
    name: "latexBlock",
    level: "block",
    start(source) {
      const blankLine = /\n[ \t]*\n/.exec(source);
      const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(
        blankLine ? source.slice(0, blankLine.index) : source,
      );
      return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
    },
    tokenizer: tokenizeBlockLatex,
  },
  {
    name: "latex",
    level: "inline",
    start(source) {
      const indices = [source.indexOf("$"), source.indexOf("\\("), source.indexOf("\\[")].filter(
        (index) => index >= 0,
      );
      return indices.length > 0 ? Math.min(...indices) : undefined;
    },
    tokenizer: tokenizeInlineLatex,
  },
];

/** A Marked instance with Pi's bare URL, strikethrough and LaTeX rules. */
export function createPiParser(): Marked {
  // The parser is built while the extension loads, so an older Pi must be reported before it.
  // Pi 0.84.0 added both the Marked export and `pi.registerMarkdownTransformer`.
  requirePiVersion("pi-file-links", "0.84.0");
  const parser = new Marked();
  class MarkdownTokenizer extends parser.Tokenizer {
    override url(src: string) {
      const token = super.url(src);
      if (!token) return undefined;
      const index = token.raw.search(CJK_PUNCTUATION);
      return index < 0 ? token : super.url(token.raw.slice(0, index));
    }
  }
  parser.setOptions({ tokenizer: new MarkdownTokenizer() });
  parser.use({
    tokenizer: {
      // Pi's MarkdownTokenizer.del, as a tokenizer override.
      del(src) {
        const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
        if (!match) {
          return undefined;
        }

        const text = match[2];
        return {
          type: "del",
          raw: match[0],
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      },
    },
    extensions: [...LATEX_MARKDOWN_EXTENSIONS],
  });
  return parser;
}
