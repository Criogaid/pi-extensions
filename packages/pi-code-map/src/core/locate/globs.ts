import { escapeRegex } from "./query.ts";

function globBodyToRegExpSource(normalized: string): string {
  let re = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "\\" && i + 1 < normalized.length) {
      re += escapeRegex(normalized[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "*" && normalized[i + 1] === "*") {
      // Git / ripgrep globstar (`**`) only crosses directory separators when it occupies a full path segment
      // (`**/...`, `.../**`, `.../**/...`, or standalone `**`). Embedded `a**b` stays within a single segment (`[^/]*`).
      const atSegStart = i === 0 || normalized[i - 1] === "/";
      const atSegEnd = i + 2 === normalized.length || normalized[i + 2] === "/";
      if (atSegStart && atSegEnd) {
        if (normalized[i + 2] === "/") {
          // `**/` matches zero or more complete path segments, never a partial filename prefix (`seafoo.ts`).
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        while (i < normalized.length && normalized[i] === "*") i++;
      }
    } else if (
      ch === "/" &&
      normalized[i + 1] === "*" &&
      normalized[i + 2] === "*" &&
      i + 3 === normalized.length
    ) {
      // `dir/**` matches entries inside `dir/`, NOT `dir` itself (matching ripgrep globset semantics).
      re += "/.*";
      i += 3;
    } else if (ch === "*") {
      re += "[^/]*";
      i++;
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (ch === "[") {
      // Character class `[abc]`, `[a-z]`, `[!a-z]`
      let j = i + 1;
      let neg = false;
      if (j < normalized.length && (normalized[j] === "!" || normalized[j] === "^")) {
        neg = true;
        j++;
      }
      if (j < normalized.length && normalized[j] === "]") j++;
      while (j < normalized.length && normalized[j] !== "]") j++;
      if (j < normalized.length && normalized[j] === "]") {
        const innerStart = i + 1 + (neg ? 1 : 0);
        const inner = normalized.slice(innerStart, j).replace(/[\\[\]]/g, "\\$&");
        re += `[${neg ? "^" : ""}${inner}]`;
        i = j + 1;
      } else {
        re += "\\[";
        i++;
      }
    } else if (ch === "{") {
      // Brace alternation `{ts,tsx}` supports nesting and skips escapes and character classes.
      let depth = 1;
      let inClass = false;
      let j = i + 1;
      const alts: string[] = [];
      let altStart = j;
      while (j < normalized.length && depth > 0) {
        const c = normalized[j];
        if (c === "\\" && j + 1 < normalized.length) {
          j += 2;
          continue;
        }
        if (inClass) {
          if (c === "]") inClass = false;
          j++;
          continue;
        }
        if (c === "[") {
          inClass = true;
          j++;
          if (j < normalized.length && (normalized[j] === "!" || normalized[j] === "^")) j++;
          if (j < normalized.length && normalized[j] === "]") j++;
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) alts.push(normalized.slice(altStart, j));
        } else if (c === "," && depth === 1) {
          alts.push(normalized.slice(altStart, j));
          altStart = j + 1;
        }
        j++;
      }
      if (depth === 0 && alts.length > 0) {
        // Match ripgrep/globset brace semantics: drop empty alternatives when non-empty ones exist (`{y,}x.ts` -> `yx.ts`).
        const nonEmptyAlts = alts.filter((a) => a.length > 0);
        if (nonEmptyAlts.length > 0) {
          re += `(?:${nonEmptyAlts.map(globBodyToRegExpSource).join("|")})`;
        }
        i = j;
      } else {
        re += "\\{";
        i++;
      }
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return re;
}

export function globToRegExp(pattern: string, anchored?: boolean): RegExp {
  const rooted = pattern.startsWith("/");
  const body = rooted ? pattern.slice(1) : pattern;
  const re = globBodyToRegExpSource(body);
  const isAnchored = rooted || (anchored ?? body.includes("/"));
  return isAnchored ? new RegExp(`^${re}$`) : new RegExp(`(?:^|/)${re}$`);
}

/** Encode a UTF-16 string into a 1-code-unit-per-UTF-8-byte Latin-1 string to match ripgrep/globset byte-level `?` semantics. */
export function toUtf8ByteString(s: string): string {
  return Buffer.from(s, "utf8").toString("latin1");
}

export function matchesGlobs(relPath: string, globs?: readonly string[]): boolean {
  if (!globs || globs.length === 0) return true;
  const normBytes = toUtf8ByteString(relPath);
  const rules: Array<{ negated: boolean; re: RegExp }> = [];
  for (const raw of globs) {
    if (!raw.trim()) continue;
    // Match ripgrep `--glob` case-sensitive UTF-8 byte semantics while preserving significant leading/trailing spaces.
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    rules.push({ negated, re: globToRegExp(toUtf8ByteString(pattern)) });
  }
  if (rules.length === 0) return true;

  // Build ancestor directory prefixes (`sub`, `sub/deep`) so directory exclusions like `!sub`
  // prevent descending into `sub` unless a later positive rule explicitly re-includes `sub` itself.
  const ancestors: string[] = [];
  const segs = relPath.split("/");
  for (let i = 1; i < segs.length; i++) {
    ancestors.push(segs.slice(0, i).join("/"));
  }
  if (ancestors.some((a) => isDirExcludedByGlobs(a, globs))) {
    return false;
  }

  // Ripgrep `--glob` ordered semantics: if any positive glob exists, start unmatched; otherwise start matched.
  let matched = !rules.some((r) => !r.negated);
  for (const rule of rules) {
    if (rule.negated) {
      if (rule.re.test(normBytes)) {
        matched = false;
      }
    } else if (rule.re.test(normBytes)) {
      matched = true;
    }
  }
  return matched;
}

function compileDirGlobRegExp(pattern: string): RegExp {
  // Strip a trailing `/` only for explicit directory patterns like `sub/` or `!sub/`,
  // leaving `sub/**` intact (`^sub/.*$`) so `!sub/**` excludes children without pruning `sub`.
  const trimmed =
    pattern.endsWith("/") && !pattern.endsWith("/**") ? pattern.slice(0, -1) : pattern;
  return globToRegExp(toUtf8ByteString(trimmed));
}

export function isDirExcludedByGlobs(relDir: string, globs?: readonly string[]): boolean {
  if (!globs || globs.length === 0) return false;
  const normBytes = toUtf8ByteString(relDir);
  const rules: Array<{ negated: boolean; re: RegExp }> = [];
  for (const raw of globs) {
    if (!raw.trim()) continue;
    if (raw.startsWith("!")) rules.push({ negated: true, re: compileDirGlobRegExp(raw.slice(1)) });
    else rules.push({ negated: false, re: compileDirGlobRegExp(raw) });
  }
  let excluded = false;
  for (const rule of rules) {
    const hitsDir = rule.re.test(normBytes);
    if (rule.negated) {
      if (hitsDir) excluded = true;
    } else if (excluded && hitsDir) {
      // Clear a directory exclusion ONLY when a later positive rule matches this directory itself.
      excluded = false;
    }
  }
  return excluded;
}

export function isDirAllowedByGlobs(relDir: string, globs?: readonly string[]): boolean {
  if (!globs || globs.length === 0) return false;
  const normBytes = toUtf8ByteString(relDir);
  let allowed = false;
  for (const raw of globs) {
    if (!raw.trim()) continue;
    const negated = raw.startsWith("!");
    const re = compileDirGlobRegExp(negated ? raw.slice(1) : raw);
    if (re.test(normBytes)) {
      allowed = !negated;
    }
  }
  return allowed;
}
