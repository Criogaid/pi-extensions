/** A JSON object: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object a line holds, or null when it holds anything else. */
export function parseJsonRecordLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function sliceHeadSafe(s: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (maxUnits >= s.length) return s;
  let end = maxUnits;
  const last = s.charCodeAt(end - 1);
  const next = s.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end--;
  }
  return s.slice(0, end);
}

/** Slice up to `maxUnits` UTF-16 code units from the end without splitting a UTF-16 surrogate pair. */
export function sliceTailSafe(s: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (maxUnits >= s.length) return s;
  let start = s.length - maxUnits;
  const first = s.charCodeAt(start);
  const prev = start > 0 ? s.charCodeAt(start - 1) : 0;
  if (first >= 0xdc00 && first <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    start++;
  }
  return s.slice(start);
}
