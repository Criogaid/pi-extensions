import { isGoTestJsonEventLine } from "../go-test-json.ts";

export function collapseRepeatedLines(
  lines: readonly string[],
  isGoTestJsonCmd = false,
): {
  lines: string[];
  collapsed: number;
} {
  const out: string[] = [];
  let totalCollapsed = 0;
  let i = 0;
  while (i < lines.length) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const count = j - i;
    if (count >= 4 && !isGoTestJsonEventLine(lines[i], isGoTestJsonCmd)) {
      out.push(lines[i]);
      out.push(`[... repeated ${count - 1} more times]`);
      totalCollapsed += count - 2;
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return { lines: out, collapsed: totalCollapsed };
}
