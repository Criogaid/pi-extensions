const GO_TEST_JSON_ACTIONS = new Set([
  "start",
  "run",
  "pause",
  "cont",
  "pass",
  "bench",
  "fail",
  "output",
  "skip",
  "attr",
  "build-output",
  "build-fail",
]);
const GO_TEST_JSON_KEYS = new Set([
  "Time",
  "Action",
  "Package",
  "Test",
  "Elapsed",
  "Output",
  "FailedBuild",
  "ImportPath",
  "Key",
  "Value",
]);

export function isGoTestJsonEventRecord(
  rec: Record<string, unknown>,
  allowPackageless = false,
): boolean {
  if (typeof rec.Action !== "string" || !GO_TEST_JSON_ACTIONS.has(rec.Action)) return false;
  if (!Object.keys(rec).every((k) => GO_TEST_JSON_KEYS.has(k))) return false;
  if (
    typeof rec.Package === "string" ||
    typeof rec.Test === "string" ||
    typeof rec.ImportPath === "string"
  ) {
    return true;
  }
  // `go tool test2json` without `-p` emits package-less protocol records (`{Time, Action, Output}` or `{Action, Output}`).
  if (allowPackageless) {
    return (
      typeof rec.Output === "string" ||
      typeof rec.Time === "string" ||
      typeof rec.Elapsed === "number"
    );
  }
  return (
    typeof rec.Time === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(rec.Time) &&
    typeof rec.Output === "string"
  );
}

export function isGoTestJsonEventLine(line: string, allowPackageless = false): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    return isGoTestJsonEventRecord(parsed as Record<string, unknown>, allowPackageless);
  } catch {
    return false;
  }
}
