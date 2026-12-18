/** Extract terminal identifier from a qualified symbol query (`Repo.save` -> `save`, `ns::Foo` -> `Foo`). */
export function terminalIdentifier(query: string): string {
  const parts = query.split(/::|\./).filter((p) => p.length > 0);
  return parts.length > 1 ? parts[parts.length - 1] : query;
}

/** Extract immediate owner identifier from a qualified query (`Repo.save` -> `Repo`, `N.A.F` -> `A`). */
export function ownerIdentifier(query: string): string | null {
  const parts = query.split(/::|\./).filter((p) => p.length > 0);
  return parts.length > 1 ? parts[parts.length - 2] : null;
}

/**
 * Match operator queries (`operator +`, `operator+`, `X::operator +`, `operator bool`) with flexible
 * whitespace between `operator` and symbolic tokens (`operator+` <-> `operator +`) while forbidding
 * prefix matches against longer symbolic operators (`operator+` never matches `operator++` or `operator+=`).
 */
export function buildOperatorFlexPattern(term: string): string | null {
  if (/[\r\n\0]/.test(term)) return null;
  const m =
    /^((?:.*?(?:::|\.))?)operator(?:[ \t]+(.+)|([^\p{ID_Start}\p{ID_Continue}\s].*))$/iu.exec(term);
  if (!m) return null;
  const prefix = m[1] ? escapeRegex(m[1]) : "";
  const rawTail = (m[2] ?? m[3] ?? "").trim();
  if (!rawTail) return null;
  if (/^[\p{ID_Start}_]|^::/u.test(rawTail)) {
    // Distinguish scalar `operator new`/`operator delete` from array `operator new[]`/`operator delete[]`.
    if (/^(?:new|delete)$/i.test(rawTail)) {
      return `${prefix}operator[ \\t]+${escapeRegex(rawTail)}(?![\\p{ID_Continue}$]|[ \\t]*\\[\\s*\\])`;
    }
    const arrAlloc = /^(new|delete)[ \t]*\[\s*\]$/i.exec(rawTail);
    if (arrAlloc) {
      return `${prefix}operator[ \\t]+${escapeRegex(arrAlloc[1])}[ \\t]*\\[\\s*\\]`;
    }
    // biome-ignore lint/style/noNonNullAssertion: rawTail is non-empty here, and the final alternatives match any character the others skip.
    const toks = rawTail.match(/::|[*&<>,]|[^\s*&<>:,]+|:/g)!;
    let body = "";
    for (let i = 0; i < toks.length; i++) {
      if (i > 0) {
        const prev = toks[i - 1];
        const cur = toks[i];
        const isPunct =
          prev === "*" ||
          prev === "&" ||
          prev === "::" ||
          prev === "<" ||
          prev === ">" ||
          prev === "," ||
          cur === "*" ||
          cur === "&" ||
          cur === "::" ||
          cur === "<" ||
          cur === ">" ||
          cur === ",";
        body += isPunct ? "[ \\t]*" : "[ \\t]+";
      }
      body += escapeRegex(toks[i]);
    }
    const lastTok = toks[toks.length - 1];
    // Forbid trailing type words, qualifiers, scope `::`, template args `<`, or pointer/reference tokens
    // (`operator A` never matches `operator A::B` or `operator A<int>`; `operator unsigned` never matches
    // `operator unsigned long`; `operator int*` never matches `operator int*const*` or `operator int**`).
    const trailingGuard =
      lastTok === "*" || lastTok === "&"
        ? "(?![ \\t]*[*&\\p{L}_])"
        : "(?![\\p{ID_Continue}$]|[ \\t]*(?:[*&<]|::)|[ \\t]+[\\p{L}_])";
    const opSep = rawTail.startsWith("::") ? "[ \\t]*" : "[ \\t]+";
    return `${prefix}operator${opSep}${body}${trailingGuard}`;
  }
  if (/^\([ \t]*\)$/.test(rawTail)) {
    return `${prefix}operator[ \\t]*\\([ \\t]*\\)`;
  }
  if (/^\[[ \t]*\]$/.test(rawTail)) {
    return `${prefix}operator[ \\t]*\\[[ \\t]*\\]`;
  }
  // C++ user-defined literal operators (`operator "" _m` <-> `operator""_m`).
  const litOp = /^""[ \t]*([\p{ID_Start}_][\p{ID_Continue}]*)$/u.exec(rawTail);
  if (litOp) {
    return `${prefix}operator[ \\t]*""[ \\t]*${escapeRegex(litOp[1])}(?![\\p{ID_Continue}$])`;
  }
  const trailingGuard = /[+\-*/%=!<>&|^~]$/.test(rawTail) ? "(?![=+\\-*<>&|])" : "";
  return `${prefix}operator[ \\t]*${escapeRegex(rawTail)}${trailingGuard}`;
}

export const CS_DTOR_RE = /^~([\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}\p{Cf}]*)$/u;
export const CS_DTOR_NOT_PART_CLASS = "[^\\p{L}\\p{Nl}\\p{Nd}\\p{Pc}\\p{Mn}\\p{Mc}\\p{Cf}]";
/** Lookahead after a C# identifier. */
export const CS_IDENTIFIER_END = "(?![\\p{L}\\p{Nl}\\p{Nd}\\p{Pc}\\p{Mn}\\p{Mc}\\p{Cf}$])";
/** Lookbehind before an operator pattern. */
export const OPERATOR_START = "(?<![\\p{L}\\p{N}_$])";
const UNICODE_ID_CHAR_RE = /^[\p{ID_Continue}$]$/u;

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildWordBoundaryRegExp(term: string, flags: string): RegExp {
  const opFlex = buildOperatorFlexPattern(term);
  const body = opFlex ?? escapeRegex(term);
  const chars = [...term];
  const pre = UNICODE_ID_CHAR_RE.test(chars[0]) ? "(?<![\\p{ID_Continue}$])" : "";
  const post = UNICODE_ID_CHAR_RE.test(chars[chars.length - 1]) ? "(?![\\p{ID_Continue}$])" : "";
  return new RegExp(`${pre}${body}${post}`, `${flags}u`);
}
