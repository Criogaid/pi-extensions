import type { CommandSegment } from "./segments.ts";

/** Normalize a filesystem path for cross-spelling spill-path matching (`/` separators, case-folded). */
export function normalizeSpillPathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase();
}

function isSpillFileOperand(
  arg: string,
  extraSpillPaths: ReadonlySet<string> | undefined,
): boolean {
  const norm = normalizeSpillPathKey(arg);
  if (extraSpillPaths?.has(norm)) return true;
  if (!norm.endsWith(".log") && !norm.endsWith(".txt")) return false;
  if (/(?:^|\/)pi-sd-[a-z0-9_-]+-[a-z0-9]+-[0-9a-f]{12}\.log$/.test(norm)) return true;
  if (/(?:^|\/)pi-shell-distill\/[^/]+\.log$/.test(norm)) return true;
  return /(?:^|\/)pi-(?:bash|powershell|codemode)-[^/]+\.(?:log|txt)$/.test(norm);
}

export function isReadingSpillFile(
  segments: readonly CommandSegment[],
  extraSpillPaths?: ReadonlySet<string>,
): boolean {
  // Any command inspecting, searching, or filtering an advertised spill backup (`cat`, `grep`, `rg`,
  // `sed`, `awk`, `jq`, `Select-String`, process substitutions `<(cat ...)`, `<(<"...")`, etc.) must pass through verbatim.
  return segments.some(
    (seg) =>
      seg.args.some((arg) => isSpillFileOperand(arg, extraSpillPaths)) ||
      seg.inputRedirectTargets.some((arg) => isSpillFileOperand(arg, extraSpillPaths)),
  );
}
