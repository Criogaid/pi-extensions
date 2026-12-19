import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../core/text.ts";

type ToolContentBlock = ToolResultEvent["content"][number];
type TextContentBlock = Extract<ToolContentBlock, { type: "text" }>;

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

/** Adjacent text blocks with their joined text, or one other block such as an image, without `text`. */
interface ContentRun {
  readonly blocks: readonly ToolContentBlock[];
  readonly text?: string;
}

function contentRuns(content: readonly ToolContentBlock[]): ContentRun[] {
  const runs: ContentRun[] = [];
  let texts: TextContentBlock[] = [];
  const closeText = () => {
    if (texts.length > 0) runs.push({ blocks: texts, text: texts.map((b) => b.text).join("") });
    texts = [];
  };
  for (const block of content) {
    if (isTextBlock(block)) {
      texts.push(block);
    } else {
      closeText();
      runs.push({ blocks: [block] });
    }
  }
  closeText();
  return runs;
}

/** The joined text of each contiguous run of text blocks. */
export function textRunsOf(content: readonly ToolContentBlock[]): string[] {
  return contentRuns(content).flatMap(({ text }) => (text === undefined ? [] : [text]));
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
  for (const { blocks, text } of contentRuns(content)) {
    if (text === undefined) {
      out.push(...blocks);
      continue;
    }
    const res = transformRun(text, runIndex++);
    originalChars += text.length;
    finalChars += res.changed ? res.text.length : text.length;
    if (res.changed) {
      changed = true;
      out.push({ type: "text", text: res.text });
    } else {
      out.push(...blocks);
    }
  }
  return { content: out, changed, originalChars, finalChars };
}
