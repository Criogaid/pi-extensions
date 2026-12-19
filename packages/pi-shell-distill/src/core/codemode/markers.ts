/** The header Pi puts before the output of a codemode script. */
export const CODEMODE_HEADER_RE =
  /^(Script (?:completed|failed)\r?\nWall time [^\r\n]+\r?\nOutput:\r?\n)/;

const TRAILER_PREFIX_RE =
  /(?:^|\r?\n)(<console_output>|Script error:|Note: models\.generateImages\(\)|\[Image )/g;
const SAVED_IMAGE_PREFIX = "[Image saved to ";
const SAVED_IMAGE_DETAILS_RE = / \([a-z]+\/[a-z0-9.+-]+, [^)\r\n]/;
const FAILED_IMAGE_TRAILER_RE =
  /^\[Image \([a-z]+\/[a-z0-9.+-]+, [^\r\n)]+\) could not be saved: [^\r\n]+\]/;

function isImageTrailerLine(line: string): boolean {
  if (!line.startsWith(SAVED_IMAGE_PREFIX)) return FAILED_IMAGE_TRAILER_RE.test(line);

  // A saved-image size cannot cross `)`. Check each span once, including when the path contains ` (`.
  let start = SAVED_IMAGE_PREFIX.length + 1; // The path contains at least one character.
  for (let close = line.indexOf(")", start); close !== -1; close = line.indexOf(")", start)) {
    if (line[close + 1] === "]" && SAVED_IMAGE_DETAILS_RE.test(line.slice(start, close)))
      return true;
    start = close + 1;
  }
  return false;
}

export function findTrailerStart(body: string, allowStart: boolean): number {
  for (const match of body.matchAll(TRAILER_PREFIX_RE)) {
    const prefix = match[1];
    const atStart = match[0] === prefix;
    if (atStart && !allowStart) continue;
    const end = match.index + match[0].length;
    if (prefix === "[Image ") {
      let lineEnd = end;
      while (lineEnd < body.length && body[lineEnd] !== "\r" && body[lineEnd] !== "\n") lineEnd++;
      if (!isImageTrailerLine(body.slice(end - prefix.length, lineEnd))) continue;
    } else if (atStart && (prefix === "<console_output>" || prefix === "Script error:")) {
      if (end < body.length && body[end] !== "\n" && !body.startsWith("\r\n", end)) continue;
    }
    return match.index;
  }
  return -1;
}

const CONSOLE_TAG_LINE_RE = /(?:^|\r?\n)(<\/?console_output>)(?=\r?\n|$)/g;
/**
 * Collect `<console_output>` / `</console_output>` line transitions in one O(N) pass so
 * marker validation can check console-block nesting in O(M) without rescanning `body`.
 */
function collectConsoleTagEvents(body: string): Array<{ pos: number; open: boolean }> {
  if (!body.includes("<console_output>")) return [];
  const events: Array<{ pos: number; open: boolean }> = [];
  for (const m of body.matchAll(CONSOLE_TAG_LINE_RE)) {
    events.push({ pos: m.index, open: m[1] === "<console_output>" });
  }
  return events;
}

const CODEMODE_MARKER_RE = /(?:^|(?<=\n))==> text ([1-9]\d*)\/([1-9]\d*) <==(?=\r?\n|$)/g;
export const CODEMODE_ANY_MARKER_RE = /(?:^|(?<=\n))==> text \d+\/\d+ <==(?=\r?\n|$)/;

interface ValidatedRunMarkers {
  readonly matches: RegExpMatchArray[];
  readonly firstIdx: number;
  readonly total: number;
}

/**
 * Validate `==> text k/N <==` markers inside a single text body in O(N + M):
 * - Pi 1.7.0 emits numbered markers only when `N >= 2` (never `1/1`), in strictly consecutive order.
 * - No host trailer (`<console_output>`, `Script error:`, etc.) may precede the first marker.
 * - No marker may sit inside an open `<console_output>` block (whether closed later or unterminated to EOF).
 */
export function extractValidatedRunMarkers(body: string): ValidatedRunMarkers | null {
  const rawMatches = [...body.matchAll(CODEMODE_MARKER_RE)];
  if (rawMatches.length === 0) return null;
  const firstPos = rawMatches[0].index ?? 0;
  const total = Number.parseInt(rawMatches[0][2], 10);
  const firstIdx = Number.parseInt(rawMatches[0][1], 10);
  // Pi 1.7.0 always places the first `==> text k/N <==` marker at offset 0 of the body (never after prose or a trailer).
  if (
    firstPos !== 0 ||
    !Number.isFinite(total) ||
    total < 2 ||
    firstIdx < 1 ||
    firstIdx + rawMatches.length - 1 > total
  ) {
    return null;
  }
  const consoleEvents = collectConsoleTagEvents(body);
  let evIdx = 0;
  let consoleOpen = false;
  for (let i = 0; i < rawMatches.length; i++) {
    const pos = rawMatches[i].index ?? 0;
    while (evIdx < consoleEvents.length && consoleEvents[evIdx].pos < pos) {
      consoleOpen = consoleEvents[evIdx].open;
      evIdx++;
    }
    if (consoleOpen) return null;
    if (i > 0) {
      const idxVal = Number.parseInt(rawMatches[i][1], 10);
      const totVal = Number.parseInt(rawMatches[i][2], 10);
      if (totVal !== total || idxVal !== firstIdx + i) return null;
    }
  }
  return { matches: rawMatches, firstIdx, total };
}

/**
 * Verify that contiguous text runs split across non-text (image) blocks collectively carry a
 * complete, consecutive Pi `==> text 1/N .. N/N <==` (`N >= 2`) sequence before enabling
 * per-run partial marker matching. Rejects lone literal `2/2` markers preceded by an image.
 */
export function hasCompleteMarkerSequenceAcrossRuns(runs: readonly string[]): boolean {
  let sharedTotal = -1;
  let expectedNext = 1;
  for (let i = 0; i < runs.length; i++) {
    let body = runs[i];
    if (i === 0) {
      const hm = CODEMODE_HEADER_RE.exec(body);
      if (hm) body = body.slice(hm[1].length);
    }
    if (!body.includes("==> text ")) continue;
    const validated = extractValidatedRunMarkers(body);
    if (!validated) return false;
    if (sharedTotal === -1) {
      sharedTotal = validated.total;
    } else if (validated.total !== sharedTotal) {
      return false;
    }
    if (validated.firstIdx !== expectedNext) return false;
    expectedNext += validated.matches.length;
  }
  return sharedTotal >= 2 && expectedNext === sharedTotal + 1;
}
