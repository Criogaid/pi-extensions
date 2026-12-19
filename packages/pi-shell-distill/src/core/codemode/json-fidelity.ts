/**
 * Normalize a JSON numeric token into a canonical exact decimal form (`sign|digits|exp10`),
 * preserving signed `-0` and running in strictly O(n) linear time without backtracking regexes.
 * Returns null for malformed tokens.
 */
function normalizeExactDecimal(tok: string): string | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(tok);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2];
  const fracPart = m[3] ?? "";
  const expStr = m[4];
  let exp = 0;
  if (expStr !== undefined) {
    const parsedExp = Number.parseInt(expStr, 10);
    if (!Number.isSafeInteger(parsedExp)) return null;
    exp = parsedExp;
  }

  const allDigits = intPart + fracPart;
  let firstNonZero = 0;
  while (firstNonZero < allDigits.length && allDigits.charCodeAt(firstNonZero) === 48 /* '0' */) {
    firstNonZero++;
  }
  if (firstNonZero === allDigits.length) {
    return neg ? "-0" : "0";
  }
  let lastNonZero = allDigits.length - 1;
  while (lastNonZero > firstNonZero && allDigits.charCodeAt(lastNonZero) === 48 /* '0' */) {
    lastNonZero--;
  }
  const digits = allDigits.slice(firstNonZero, lastNonZero + 1);
  const scale = exp - fracPart.length + (allDigits.length - 1 - lastNonZero);
  return `${neg ? "-" : ""}${digits}e${scale}`;
}

function isLossyJsonNumberToken(tok: string): boolean {
  const rawCanon = normalizeExactDecimal(tok);
  if (rawCanon === null) return true;
  const n = Number(tok);
  if (!Number.isFinite(n)) return true;
  const renderedCanon = normalizeExactDecimal(String(n));
  if (renderedCanon === null) return true;
  return rawCanon !== renderedCanon;
}

/** The strings, numbers and object or array bounds of valid JSON text. */
const JSON_TOKEN_RE = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]]/g;
const KEY_END_RE = /[ \t\r\n]*:/y;

/**
 * Whether `JSON.parse` loses something from `json`, which must be valid JSON:
 * 1. A number whose exact value (or signed `-0`) changes under `JSON.parse` + `String(n)`.
 * 2. An object with duplicate member names, which `JSON.parse` silently overwrites.
 */
export function hasLossyNumberOrDuplicateKey(json: string): boolean {
  /** Member names of the open objects. An open array has none. */
  const open: Array<Set<string> | null> = [];
  for (const { 0: token, index } of json.matchAll(JSON_TOKEN_RE)) {
    switch (token[0]) {
      case "{":
        open.push(new Set());
        break;
      case "[":
        open.push(null);
        break;
      case "}":
      case "]":
        open.pop();
        break;
      case '"': {
        KEY_END_RE.lastIndex = index + token.length;
        const names = open.at(-1);
        if (!names || !KEY_END_RE.test(json)) break;
        const name: unknown = JSON.parse(token);
        if (typeof name !== "string" || names.has(name)) return true;
        names.add(name);
        break;
      }
      default:
        if (isLossyJsonNumberToken(token)) return true;
    }
  }
  return false;
}
