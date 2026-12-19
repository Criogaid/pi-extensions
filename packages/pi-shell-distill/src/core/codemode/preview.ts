const TRAILING_HOST_NOTICE_RE =
  /^\[(?:Full output:|Could not save the full output:|Image saved|Saved image|Image \([^\r\n]+ could not be saved:)[^\r\n]*\]$/i;
const TRUNCATION_MARKER_EXACT_RE = /^…(?:(\d+)\s+tokens\s+)?[^…\r\n]*truncated…$/;

function tokenEstimateMatchesUtf16Len(utf16Len: number, expectedTokens: number): boolean {
  return expectedTokens === Math.ceil(utf16Len / 4);
}

function countLineSegments(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/**
 * Verify that the visible preview content after Pi's `Warning: truncated output` banner actually
 * derives from `fullRaw` (strictly O(N) via precomputed LCP/LCS, preserving payload leading/trailing
 * CR/LF bytes, validating Pi's UTF-16 token/line counts and omitted-token count, and scanning every
 * ellipsis position so adjacent literal `…truncated` text never shadows the host delimiter), and
 * return the host-added trailing notice lines on a match.
 */
export function matchPreviewAgainstFullRaw(body: string, fullRaw: string): string | null {
  if (!body.startsWith("Warning: truncated output")) return null;
  let start = 0;
  let expectedOrigTokens: number | null = null;
  let expectedLines: number | null = null;

  const firstNl = body.indexOf("\n");
  if (firstNl === -1) return null;
  const bannerIsCrlf = firstNl > 0 && body[firstNl - 1] === "\r";
  const line1 = body.slice(0, bannerIsCrlf ? firstNl - 1 : firstNl);
  const origTokM = /\(original token count:\s*(\d+)\)/i.exec(line1);
  if (origTokM) expectedOrigTokens = Number.parseInt(origTokM[1], 10);
  start = firstNl + 1;

  if (body.startsWith("Total output lines:", start)) {
    const secondNl = body.indexOf("\n", start);
    if (secondNl === -1) return null;
    const line2 = body.slice(
      start,
      secondNl > start && body[secondNl - 1] === "\r" ? secondNl - 1 : secondNl,
    );
    const linesM = /^Total output lines:\s*(\d+)$/i.exec(line2);
    if (linesM) expectedLines = Number.parseInt(linesM[1], 10);
    start = secondNl + 1;
  }

  // Consume at most one blank separator line matching the banner's own EOL (preserve payload leading CR/LF).
  if (bannerIsCrlf && body[start] === "\r" && body[start + 1] === "\n") start += 2;
  else if (!bannerIsCrlf && body[start] === "\n") start += 1;

  // Strip trailing host notices (`[Full output: ...]`, `[Image saved: ...]`) in strictly O(N) reverse scan,
  // matching the notice separator's own EOL so any payload-final `\r` or `\n` stays intact.
  let end = body.length;
  let strippedNotice = false;
  let noticeSepIsCrlf = false;
  const collectedNotices: string[] = [];
  while (end > start) {
    let probeEnd = end;
    if (!strippedNotice) {
      while (probeEnd > start && (body[probeEnd - 1] === "\n" || body[probeEnd - 1] === "\r")) {
        probeEnd--;
      }
    }
    const prevNl = body.lastIndexOf("\n", probeEnd - 1);
    const lineStart = prevNl < start ? start : prevNl + 1;
    const lineText = body.slice(lineStart, probeEnd);
    if (!TRAILING_HOST_NOTICE_RE.test(lineText)) break;
    collectedNotices.push(lineText.trim());
    strippedNotice = true;
    end = lineStart;
    if (end > start && body[end - 1] === "\n") {
      end--;
      if (end > start && body[end - 1] === "\r") {
        end--;
        noticeSepIsCrlf = true;
      } else {
        noticeSepIsCrlf = false;
      }
    }
  }
  if (strippedNotice) {
    // Pi inserts `\n\n` (or `\r\n\r\n`) before the notice block; consume at most one matching blank line.
    if (noticeSepIsCrlf) {
      if (end >= start + 2 && body[end - 2] === "\r" && body[end - 1] === "\n") end -= 2;
    } else if (end > start && body[end - 1] === "\n") {
      end -= 1;
    }
  }
  const trailingNotices = collectedNotices.reverse().join("\n");

  if (
    expectedOrigTokens !== null &&
    !tokenEstimateMatchesUtf16Len(fullRaw.length, expectedOrigTokens)
  ) {
    return null;
  }
  if (expectedLines !== null && countLineSegments(fullRaw) !== expectedLines) {
    return null;
  }

  const stripped = body.slice(start, end);
  if (stripped.length === 0) return null;

  // Precompute longest common prefix & suffix lengths ONCE in O(N) so every candidate marker checks in O(1).
  const minLen = Math.min(stripped.length, fullRaw.length);
  let lcp = 0;
  while (lcp < minLen && stripped.charCodeAt(lcp) === fullRaw.charCodeAt(lcp)) lcp++;
  let lcs = 0;
  while (
    lcs < minLen &&
    stripped.charCodeAt(stripped.length - 1 - lcs) === fullRaw.charCodeAt(fullRaw.length - 1 - lcs)
  ) {
    lcs++;
  }

  // Scan every `…` occurrence (without skipping past the closing `…`) so adjacent literal `…truncated`
  // at the head cut cannot shadow the immediately following host `…N tokens truncated…` delimiter.
  let openEllipsis = stripped.indexOf("…");
  while (openEllipsis !== -1) {
    const closeEllipsis = stripped.indexOf("…", openEllipsis + 1);
    if (closeEllipsis === -1) break;
    const markerLen = closeEllipsis - openEllipsis + 1;
    if (markerLen <= 64) {
      const m = TRUNCATION_MARKER_EXACT_RE.exec(stripped.slice(openEllipsis, closeEllipsis + 1));
      if (m) {
        const headLen = openEllipsis;
        const tailLen = stripped.length - (closeEllipsis + 1);
        if (
          (headLen > 0 || tailLen > 0) &&
          headLen <= lcp &&
          tailLen <= lcs &&
          headLen + tailLen <= fullRaw.length
        ) {
          if (m[1] === undefined) return trailingNotices;
          const expectedOmitted = Number.parseInt(m[1], 10);
          const removedRaw = fullRaw.length - headLen - tailLen;
          // Pi's `truncateOutput` computes `removed = combined.length - headChars - tailChars` before
          // surrogate-safe `sliceHead`/`sliceTail` may back off by 1 UTF-16 unit at a split surrogate pair.
          const headAtSurrogate =
            headLen + 1 < fullRaw.length &&
            fullRaw.charCodeAt(headLen) >= 0xd800 &&
            fullRaw.charCodeAt(headLen) <= 0xdbff &&
            fullRaw.charCodeAt(headLen + 1) >= 0xdc00 &&
            fullRaw.charCodeAt(headLen + 1) <= 0xdfff;
          const tailCut = fullRaw.length - tailLen;
          const tailAtSurrogate =
            tailCut >= 2 &&
            fullRaw.charCodeAt(tailCut - 2) >= 0xd800 &&
            fullRaw.charCodeAt(tailCut - 2) <= 0xdbff &&
            fullRaw.charCodeAt(tailCut - 1) >= 0xdc00 &&
            fullRaw.charCodeAt(tailCut - 1) <= 0xdfff;
          const minRemoved = Math.max(
            0,
            removedRaw - (headAtSurrogate ? 1 : 0) - (tailAtSurrogate ? 1 : 0),
          );
          if (
            expectedOmitted >= Math.ceil(minRemoved / 4) &&
            expectedOmitted <= Math.ceil(removedRaw / 4)
          ) {
            return trailingNotices;
          }
        }
      }
    }
    openEllipsis = closeEllipsis;
  }

  return fullRaw.includes(stripped) ? trailingNotices : null;
}
