import { COMPILER_DIAG_LINE_RE, INLINE_PROGRESS_DIAG_RE } from "../line-signals.ts";

const BUILD_PROGRESS_RE =
  /^(?:\[\s*\d+\s*\/\s*\d+\s*\]\s+(?:Building|Compiling|Linking|Generating|Scanning|Copying|Checking|Automatic)\b|\s*(?:Compiling|Downloading|Downloaded|Fresh|Checking)\s+\S+\s+v\d|\s*#\d+\s+\[\d+\/\d+\]\s+)/;

export function collapseBuildProgress(lines: readonly string[]): {
  lines: string[];
  collapsed: number;
} {
  const out: string[] = [];
  let run: string[] = [];
  let totalCollapsed = 0;

  const flush = () => {
    if (run.length === 0) return;
    if (run.length >= 4) {
      totalCollapsed += run.length - 1;
      out.push(
        `[... ${run.length - 1} build progress lines collapsed; last: ${run[run.length - 1]}]`,
      );
    } else {
      out.push(...run);
    }
    run = [];
  };

  for (const line of lines) {
    if (
      BUILD_PROGRESS_RE.test(line) &&
      !INLINE_PROGRESS_DIAG_RE.test(line) &&
      !COMPILER_DIAG_LINE_RE.test(line)
    ) {
      run.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return { lines: out, collapsed: totalCollapsed };
}
