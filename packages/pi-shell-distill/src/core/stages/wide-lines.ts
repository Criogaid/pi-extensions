import { CR_ERROR_SIGNAL_RE, hasStructuredErrorSignal } from "../ansi.ts";
import { isGoTestJsonEventLine } from "../go-test-json.ts";
import { COMPILER_DIAG_LINE_RE, TEST_FAIL_SIGNAL_RE } from "../line-signals.ts";
import { sliceHeadSafe, sliceTailSafe } from "../text.ts";

function isProtectedDiagnosticLine(line: string): boolean {
  if (
    TEST_FAIL_SIGNAL_RE.test(line) ||
    COMPILER_DIAG_LINE_RE.test(line) ||
    CR_ERROR_SIGNAL_RE.test(line)
  ) {
    return true;
  }
  const trimmed = line.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return hasStructuredErrorSignal(parsed as Record<string, unknown>);
      }
    } catch {
      // Not valid JSON
    }
  }
  return false;
}

/** Recognize ripgrep `--json` protocol records independently of JSON key ordering so match byte offsets stay valid. */
function isRipgrepJsonEventLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    if (
      rec.type !== "begin" &&
      rec.type !== "end" &&
      rec.type !== "match" &&
      rec.type !== "context" &&
      rec.type !== "summary"
    ) {
      return false;
    }
    if (typeof rec.data !== "object" || rec.data === null || Array.isArray(rec.data)) return false;
    const data = rec.data as Record<string, unknown>;
    if (rec.type === "match" || rec.type === "context") {
      return (
        typeof data.path === "object" &&
        typeof data.lines === "object" &&
        Array.isArray(data.submatches)
      );
    }
    return true;
  } catch {
    return false;
  }
}

export function capWideLines(
  lines: readonly string[],
  maxLineChars: number,
  isGoTestJsonCmd = false,
): { lines: string[]; capped: number } {
  const diagCeiling = Math.max(maxLineChars * 8, 16_000);

  let capped = 0;
  const out = lines.map((line) => {
    // Preserve `go test -json` / `go tool test2json` and `rg --json` protocol event JSON lines intact so structured output & offsets stay valid.
    if (isGoTestJsonEventLine(line, isGoTestJsonCmd) || isRipgrepJsonEventLine(line)) return line;
    const limit = isProtectedDiagnosticLine(line)
      ? diagCeiling
      : Math.max(0, Math.floor(maxLineChars));
    if (line.length <= limit) return line;
    capped++;
    if (limit <= 0) return "";
    if (limit === 1) return "…";

    // Fit full omission marker when budget allows; otherwise fall back to compact `…` while strictly obeying `limit`
    // and never splitting UTF-16 surrogate pairs.
    const sampleMarker = ` [... ${line.length} chars omitted ...] `;
    if (limit >= sampleMarker.length + 8) {
      const usable = limit - sampleMarker.length;
      const headChars = Math.max(4, Math.floor(usable * 0.72));
      const tailChars = Math.max(2, usable - headChars);
      const head = sliceHeadSafe(line, headChars);
      const tail = sliceTailSafe(line, tailChars);
      const omitted = line.length - head.length - tail.length;
      const result = `${head} [... ${omitted} chars omitted ...] ${tail}`;
      return result.length <= limit ? result : `${sliceHeadSafe(line, limit - 1)}…`;
    }
    const usable = limit - 1;
    const headChars = Math.max(1, Math.floor(usable * 0.7));
    const tailChars = usable - headChars;
    const head = sliceHeadSafe(line, headChars);
    const tail = tailChars > 0 ? sliceTailSafe(line, tailChars) : "";
    return tail.length > 0 ? `${head}…${tail}` : `${head}…`;
  });
  return { lines: out, capped };
}
