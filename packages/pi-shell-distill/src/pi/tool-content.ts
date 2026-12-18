import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";

export type ToolContentBlock = ToolResultEvent["content"][number];
export type TextContentBlock = Extract<ToolContentBlock, { type: "text" }>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isTextBlock(block: ToolContentBlock): block is TextContentBlock {
  return block.type === "text" && typeof block.text === "string";
}

export function extractFullOutputPath(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  if (typeof details.fullOutputPath === "string" && details.fullOutputPath.length > 0) {
    return details.fullOutputPath;
  }
  return undefined;
}

/**
 * Transform contiguous runs of text blocks in place so non-text blocks (e.g. images)
 * keep their exact position and adjacent text boundaries.
 */
export function transformContiguousTextRuns(
  content: readonly ToolContentBlock[],
  transformRun: (joined: string, runIndex: number) => { text: string; changed: boolean },
): { content: ToolContentBlock[]; changed: boolean; originalChars: number; finalChars: number } {
  const out: ToolContentBlock[] = [];
  let changed = false;
  let originalChars = 0;
  let finalChars = 0;
  let runIndex = 0;
  let i = 0;

  while (i < content.length) {
    const block = content[i];
    if (!isTextBlock(block)) {
      out.push(block);
      i++;
      continue;
    }
    const runStart = i;
    const parts: string[] = [];
    while (i < content.length) {
      const cur = content[i];
      if (!isTextBlock(cur)) break;
      parts.push(cur.text);
      i++;
    }
    const joined = parts.join("");
    originalChars += joined.length;
    const res = transformRun(joined, runIndex++);
    if (res.changed) {
      changed = true;
      finalChars += res.text.length;
      out.push({ type: "text", text: res.text });
    } else {
      finalChars += joined.length;
      for (let k = runStart; k < i; k++) out.push(content[k]);
    }
  }

  return { content: out, changed, originalChars, finalChars };
}
