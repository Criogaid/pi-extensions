/** One UTF-8 scan with independent whole-line budgets for display and scripts. */
import { displayCarriageReturns, ROW_SEPARATOR, type AnchorFormatter } from "./anchor-format.ts";
import { formatByteSize } from "./budgets.ts";
import { scanTextLines } from "./text-stream.ts";
import type { ReadPage } from "./report-schema.ts";

const CR_EXPANSION = Buffer.byteLength(displayCarriageReturns("\r")) - 1;

export async function readWindow(
  path: string,
  start: number,
  limit: number,
  maxBytes: number,
  anchors: AnchorFormatter | undefined,
  signal: AbortSignal,
) {
  const rows: string[] = [];
  const lines: [string, string][] = [];
  const parts: string[] = [];
  let displayBytes = 0;
  let scriptBytes = 0;
  let displayedCR = false;
  const stats = await scanTextLines(
    path,
    (number) =>
      number >= start &&
      number - start < limit &&
      (displayBytes <= maxBytes || scriptBytes <= maxBytes),
    ({ number, text, ending, byteLength, carriageReturns }) => {
      const anchor = anchors?.anchor(number, text);
      const prefix = anchor ? anchor + ROW_SEPARATOR : "";
      const size = byteLength + Buffer.byteLength(prefix);
      // A channel stops at the first row it cannot fit, even if later rows are shorter.
      displayBytes += size + carriageReturns * CR_EXPANSION + Number(rows.length > 0);
      if (displayBytes <= maxBytes) {
        displayedCR ||= carriageReturns > 0;
        rows.push(prefix + displayCarriageReturns(text));
      }
      scriptBytes += size + (anchor ? Number(lines.length > 0) : ending.length);
      if (scriptBytes <= maxBytes) {
        if (anchor) lines.push([anchor, text]);
        else parts.push(text + ending);
      }
    },
    {
      signal,
      bound: {
        maxBytes,
        onExceeded() {
          displayBytes = maxBytes + 1;
          scriptBytes = maxBytes + 1;
        },
      },
    },
  );
  if (stats.hasNul) return stats;
  const next = (count: number) =>
    count > 0 && start + count <= stats.totalLines ? start + count : undefined;
  const count = anchors ? lines.length : parts.length;
  const page: ReadPage = anchors ? { lines } : { text: parts.join("") };
  const offset = next(count);
  if (offset !== undefined) page.nextOffset = offset;
  if (scriptBytes > maxBytes) {
    page.truncated = true;
    if (!count) page.lineTooLong = true;
  }
  return {
    ...stats,
    page,
    rows,
    displayedCR,
    nextOffset: next(rows.length),
    limitText: displayBytes > maxBytes ? formatByteSize(maxBytes) : undefined,
  };
}
