import { escapeRegex } from "./query.ts";

/**
 * Build a ripgrep/JS-compatible case-insensitive regex admitting `U+0130` (`İ` -> `i\u0307`) whenever
 * JS `toLowerCase()` substring matching can match across an `İ` expansion (contains `i\u0307`, ends with `i`,
 * or starts with `\u0307`). Returns `null` when plain `--fixed-strings --ignore-case` is already exact.
 */
export function buildDottedIRegex(s: string): string | null {
  const lo = s.toLowerCase();
  if (!lo.includes("i\u0307") && !lo.endsWith("i") && !lo.startsWith("\u0307")) {
    return null;
  }
  let rx = "";
  let idx = 0;
  if (lo.startsWith("\u0307")) {
    rx += "(?:\u0307|\u0130)";
    idx = 1;
  }
  while (idx < lo.length) {
    if (lo[idx] === "i" && lo[idx + 1] === "\u0307") {
      rx += "(?:i\u0307|\u0130)";
      idx += 2;
    } else if (idx === lo.length - 1 && lo[idx] === "i") {
      rx += "(?:i|\u0130)";
      idx += 1;
    } else {
      // biome-ignore lint/style/noNonNullAssertion: idx is below lo.length inside this loop.
      const cp = lo.codePointAt(idx)!;
      const cpLen = cp > 0xffff ? 2 : 1;
      rx += escapeRegex(lo.slice(idx, idx + cpLen));
      idx += cpLen;
    }
  }
  return rx;
}

let cachedBmpCaseEquivMap: Map<string, number[]> | null = null;

let cachedSimpleFoldTable: Map<number, string> | null = null;

/**
 * Build complete BMP 1-to-1 Unicode simple case-folding equivalence classes verified directly against
 * JS RegExp `/iu` (e.g. `U+0390` <-> `U+1FD3`, `U+03B0` <-> `U+1FE3`, `ſ` <-> `s`, `K` <-> `k`,
 * `µ` <-> `μ`, `ǅ` <-> `ǆ`/`Ǆ`, `ﬅ` <-> `ﬆ`, while keeping `İ`, `ı`, and `ß` distinct).
 * Shared by candidate discovery and definition ranking so they never disagree (~8ms once per process).
 */
export function ensureCaseFoldTables(): {
  equivByFold: Map<string, number[]>;
  foldByCp: Map<number, string>;
} {
  if (cachedBmpCaseEquivMap && cachedSimpleFoldTable) {
    return { equivByFold: cachedBmpCaseEquivMap, foldByCp: cachedSimpleFoldTable };
  }
  const byKey = new Map<string, number[]>();
  for (let cp = 0x41; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const s = String.fromCharCode(cp);
    const lo = s.toLowerCase();
    const up = s.toUpperCase();
    if (up === s && lo === s) continue;
    const key = lo.toUpperCase();
    let arr = byKey.get(key);
    if (!arr) {
      arr = [];
      byKey.set(key, arr);
    }
    arr.push(cp);
  }
  const equivByFold = new Map<string, number[]>();
  const foldByCp = new Map<number, string>();
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const visited = new Array<boolean>(group.length).fill(false);
    for (let i = 0; i < group.length; i++) {
      if (visited[i]) continue;
      const base = String.fromCharCode(group[i]);
      const re = new RegExp(`^${escapeRegex(base)}$`, "iu");
      const cls = [group[i]];
      visited[i] = true;
      for (let j = i + 1; j < group.length; j++) {
        if (!visited[j] && re.test(String.fromCharCode(group[j]))) {
          visited[j] = true;
          cls.push(group[j]);
        }
      }
      if (cls.length < 2) continue;
      const canonCp =
        cls.find((c) => c >= 0x61 && c <= 0x7a) ??
        cls.find((c) => String.fromCharCode(c).toLowerCase() === String.fromCharCode(c)) ??
        cls[0];
      const canon = String.fromCharCode(canonCp);
      for (const c of cls) foldByCp.set(c, canon);
      equivByFold.set(canon, cls);
    }
  }
  cachedBmpCaseEquivMap = equivByFold;
  cachedSimpleFoldTable = foldByCp;
  return { equivByFold, foldByCp };
}

/** Case-fold `s` consistently with JS `/iu` 1-to-1 simple case-folding (never expanding U+0130 `İ` to 2 chars). */
export function foldCase(s: string): string {
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase();
  const { foldByCp } = ensureCaseFoldTables();
  let out = "";
  for (const ch of s) {
    // biome-ignore lint/style/noNonNullAssertion: a character produced by string iteration is never empty.
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) {
      out += ch.toLowerCase();
    } else if (cp <= 0xffff) {
      const mapped = foldByCp.get(cp);
      if (mapped !== undefined) {
        out += mapped;
      } else {
        const lo = ch.toLowerCase();
        out += lo.length === 1 ? lo : ch;
      }
    } else {
      const lo = ch.toLowerCase();
      out += lo.length === ch.length ? lo : ch;
    }
  }
  return out;
}
