/** Plain-text shaping shared by reports and terminal rendering. */

/** Collapse CR, LF, Unicode line separators, and whitespace runs into single spaces on one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function preview(text: string, max: number): string {
  const line = oneLine(text);
  if (line.length <= max) return line;
  // Cut only between complete UTF-16 characters.
  const last = line.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${line.slice(0, end)}...`;
}

/** Cut UTF-8 text to at most `maxBytes` on whole Unicode code points so surrogate pairs stay intact. */
export function sliceUtf8(text: string, maxBytes: number): { text: string; omittedBytes: number } {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= maxBytes) return { text, omittedBytes: 0 };
  let size = 0;
  let end = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (size + charBytes > maxBytes) break;
    size += charBytes;
    end += char.length;
  }
  return { text: text.slice(0, end), omittedBytes: total - size };
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}
