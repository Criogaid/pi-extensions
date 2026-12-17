import type { CommandSegment } from "./segments.ts";

/** Normalize a filesystem path for cross-spelling spill-path matching (`/` separators, case-folded). */
export function normalizeSpillPathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase();
}

function isSpillFileOperand(
  arg: string,
  spillDir: string | undefined,
  extraSpillPaths?: ReadonlySet<string>,
): boolean {
  const norm = normalizeSpillPathKey(arg);
  if (extraSpillPaths && extraSpillPaths.size > 0 && extraSpillPaths.has(norm)) return true;
  if (!norm.endsWith(".log") && !norm.endsWith(".txt")) return false;
  if (/(?:^|\/)pi-sd-[a-z0-9_-]+-[a-z0-9]+-[0-9a-f]{12}\.log$/.test(norm)) return true;
  if (/(?:^|\/)pi-shell-distill\/[^/]+\.log$/.test(norm)) return true;
  if (/(?:^|\/)pi-(?:bash|powershell|codemode)-[^/]+\.(?:log|txt)$/.test(norm)) return true;
  if (spillDir) {
    const normDir = normalizeSpillPathKey(spillDir);
    if (normDir.length > 0 && norm.startsWith(`${normDir}/`)) return true;
  }
  return false;
}

export function isReadingSpillFile(
  segments: readonly CommandSegment[],
  spillDir: string | undefined,
  extraSpillPaths?: ReadonlySet<string>,
): boolean {
  // Any command inspecting, searching, or filtering an advertised spill backup (`cat`, `grep`, `rg`,
  // `sed`, `awk`, `jq`, `Select-String`, process substitutions `<(cat ...)`, `<(<"...")`, etc.) must pass through verbatim.
  return segments.some(
    (seg) =>
      seg.args.some((arg) => isSpillFileOperand(arg, spillDir, extraSpillPaths)) ||
      seg.inputRedirectTargets.some((arg) => isSpillFileOperand(arg, spillDir, extraSpillPaths)),
  );
}
