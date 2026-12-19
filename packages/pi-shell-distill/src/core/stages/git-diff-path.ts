/** Prefixes that the command sets, through options or `-c`. Unset ones are Git's defaults. */
export interface DiffPrefixes {
  readonly srcPrefix?: string;
  readonly dstPrefix?: string;
  /** `git diff -R` swaps the old and new sides. */
  readonly reversed?: boolean;
}

const ESCAPE_BY_BYTE: ReadonlyMap<number, string> = new Map([
  [0x07, "\\a"],
  [0x08, "\\b"],
  [0x09, "\\t"],
  [0x0a, "\\n"],
  [0x0b, "\\v"],
  [0x0c, "\\f"],
  [0x0d, "\\r"],
  [0x22, '\\"'],
  [0x5c, "\\\\"],
]);

/** Git's `quote.c` C-quoting: high bytes in octal as with `core.quotePath=true`, or kept as with `false`. */
function gitCQuote(text: string, quoteHighBytes: boolean): string {
  let out = "";
  // One character per byte, or per UTF-16 unit when high bytes stay as they are.
  for (const char of quoteHighBytes ? Buffer.from(text, "utf8").toString("latin1") : text) {
    const code = char.charCodeAt(0);
    const isQuoted = code < 0x20 || code === 0x7f || (quoteHighBytes && code > 0x7f);
    out += ESCAPE_BY_BYTE.get(code) ?? (isQuoted ? `\\${code.toString(8).padStart(3, "0")}` : char);
  }
  return out;
}

/** Keep the quotes around a path that needs its escapes. */
function requote(inner: string): string {
  return inner.includes("\\") || inner.includes('"') ? `"${inner}"` : inner;
}

/** The non-empty path of a header that repeats it: `open` path `middle` path `close`. */
function repeatedPath(header: string, open: string, middle: string, close = ""): string | null {
  const half = (header.length - open.length - middle.length - close.length) / 2;
  if (half < 1 || !Number.isInteger(half)) return null;
  const path = header.slice(open.length, open.length + half);
  return header === `${open}${path}${middle}${path}${close}` ? path : null;
}

/** The path in `<src><path> <dst><path>`, plain or C-quoted. */
function pathWithPrefixes(names: string, src: string, dst: string): string | null {
  const plain = repeatedPath(names, src, ` ${dst}`);
  if (plain !== null) return plain;
  for (const quoteHigh of [true, false]) {
    const open = `"${gitCQuote(src, quoteHigh)}`;
    const quoted = repeatedPath(names, open, `" "${gitCQuote(dst, quoteHigh)}`, '"');
    if (quoted !== null) return requote(quoted);
  }
  return null;
}

/** The path behind two different one-letter prefixes: `a/` and `b/`, or `--mnemonic-prefix` such as `i/` and `w/`. */
function pathWithLetterPrefixes(names: string): string | null {
  const isLetterPrefix = (prefix: string) => /^[a-z]\/$/.test(prefix);
  const left = names.slice(0, 2);
  const rightAt = (names.length - 5) / 2 + 3;
  const right = names.slice(rightAt, rightAt + 2);
  if (isLetterPrefix(left) && isLetterPrefix(right) && left !== right) {
    return repeatedPath(names, left, ` ${right}`);
  }
  const quotedLeft = names.slice(1, 3);
  const quotedRightAt = (names.length - 9) / 2 + 6;
  const quotedRight = names.slice(quotedRightAt, quotedRightAt + 2);
  if (!isLetterPrefix(quotedLeft) || !isLetterPrefix(quotedRight) || quotedLeft === quotedRight) {
    return null;
  }
  const quoted = repeatedPath(names, `"${quotedLeft}`, `" "${quotedRight}`, '"');
  return quoted === null ? null : requote(quoted);
}

function stripPrefix(path: string, prefix: string): string {
  if (!prefix) return path;
  if (path.startsWith(prefix)) return path.slice(prefix.length);
  for (const quoteHigh of [true, false]) {
    const open = `"${gitCQuote(prefix, quoteHigh)}`;
    if (path.startsWith(open) && path.endsWith('"')) return requote(path.slice(open.length, -1));
  }
  return path;
}

/**
 * The repository path of one file's diff, from its header lines without their line ends:
 * 1) `rename to` / `copy to` headers are always exact unprefixed repository-relative paths.
 * 2) For non-rename `diff --git <L> <R>`, matching the repeated path resolves configured prefixes, `--no-prefix`
 *    (`<P> <P>`, including `b/test`, `a/test`, `A b/test`), default `a/<P> b/<P>`, and
 *    `--mnemonic-prefix` (`i/<P> w/<P>`) without blindly stripping a real leading `b/` directory.
 * 3) Only fall back to `+++ `/`--- ` headers when the above did not resolve, stripping `a/`/`b/`
 *    only when the diff header uses the `a/`+`b/` prefix convention.
 */
export function resolveDiffPath(
  headerLines: readonly string[],
  { srcPrefix, dstPrefix, reversed }: DiffPrefixes,
): string {
  const [firstLine] = headerLines;
  let plusPath = "";
  let minusPath = "";
  let renamePath = "";
  for (const line of headerLines) {
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      renamePath = line.slice(line.indexOf(" to ") + 4);
    } else if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      const path = line.slice(4).replace(/\t.*$/, "");
      if (path === "/dev/null") continue;
      if (line.startsWith("+")) plusPath = path;
      else minusPath = path;
    }
  }
  if (renamePath) return renamePath;

  const isConfigured = srcPrefix !== undefined || dstPrefix !== undefined || reversed === true;
  const sides = [srcPrefix ?? "a/", dstPrefix ?? "b/"];
  const [oldPrefix, newPrefix] = reversed ? sides.reverse() : sides;

  if (firstLine.startsWith("diff --git ")) {
    const names = firstLine.slice("diff --git ".length);
    const path =
      (isConfigured ? pathWithPrefixes(names, oldPrefix, newPrefix) : null) ??
      repeatedPath(names, "", " ") ??
      pathWithLetterPrefixes(names);
    if (path !== null) return path;
  }

  const hasPrefixes =
    isConfigured ||
    (/^diff --git "?a\//.test(firstLine) && / "?b\//.test(firstLine)) ||
    (/^"?a\//.test(minusPath) && /^"?b\//.test(plusPath));
  if (plusPath) return hasPrefixes ? stripPrefix(plusPath, newPrefix) : plusPath;
  if (minusPath) return hasPrefixes ? stripPrefix(minusPath, oldPrefix) : minusPath;
  return (
    /^diff --git a\/.+? b\/(.+)$/.exec(firstLine)?.[1] ??
    /^diff --(?:cc|combined) (.+)$/.exec(firstLine)?.[1] ??
    firstLine
  );
}
