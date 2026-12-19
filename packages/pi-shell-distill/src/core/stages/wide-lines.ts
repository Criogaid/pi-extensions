import { isGoTestJsonEventLine } from "../go-test-json.ts";
import { COMPILER_DIAG_LINE_RE, isDiagnosticLine, TEST_FAIL_SIGNAL_RE } from "../line-signals.ts";
import { isRecord, parseJsonRecordLine, sliceHeadSafe, sliceTailSafe } from "../text.ts";

function isProtectedDiagnosticLine(line: string): boolean {
  return (
    TEST_FAIL_SIGNAL_RE.test(line) || COMPILER_DIAG_LINE_RE.test(line) || isDiagnosticLine(line)
  );
}

/** Recognize ripgrep `--json` protocol records independently of JSON key ordering so match byte offsets stay valid. */
function isRipgrepJsonEventLine(line: string): boolean {
  const record = parseJsonRecordLine(line);
  if (!record || !isRecord(record.data)) return false;
  const { type, data } = record;
  if (type === "match" || type === "context") {
    return (
      typeof data.path === "object" &&
      typeof data.lines === "object" &&
      Array.isArray(data.submatches)
    );
  }
  return type === "begin" || type === "end" || type === "summary";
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
