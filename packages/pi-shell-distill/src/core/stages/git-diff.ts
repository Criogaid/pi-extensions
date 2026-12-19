import { extractGitLinePrefixes } from "../command/git.ts";
import type { CommandSegment } from "../command/segments.ts";
import { sliceHeadSafe } from "../text.ts";
import { type DiffPrefixes, resolveDiffPath } from "./git-diff-path.ts";

const GIT_DIFF_HEADER_RE = /(?:^|\n)diff --(?:git|cc|combined) /;
const COLORED_GIT_DIFF_HEADER_RE = /(?:^|\n)\x1b\[[0-9;]*mdiff --(?:git|cc|combined) /;
const COLORED_HEADER_LINE_RE =
  /^(?:\x1b\[[0-9;]*m)+diff --(?:git|cc|combined) [^\r\n]*(?:\r?\n|$)/gm;
const COLORED_META_LINE_RE =
  /^(?:\x1b\[[0-9;]*m)*(?:index [0-9a-f]{3,64}(?:,[0-9a-f]{3,64})*\.\.[0-9a-f]{3,64}(?: [0-7]{6})?(?:\x1b\[[0-9;]*m)*(?:\r?\n|$)|(?:new|deleted) file mode [0-7]{6}(?:\x1b\[[0-9;]*m)*(?:\r?\n|$)|(?:old|new) mode [0-7]{6}(?:\x1b\[[0-9;]*m)*(?:\r?\n|$)|mode [0-7]{6}(?:,[0-7]{6})*\.\.[0-7]{6}(?:\x1b\[[0-9;]*m)*(?:\r?\n|$)|(?:rename|copy) (?:from|to) [^\r\n]+(?:\r?\n|$)|(?:dis)?similarity index \d{1,3}%(?:\x1b\[[0-9;]*m)*(?:\r?\n|$)|Binary files [^\r\n]+ and [^\r\n]+ differ(?:\x1b\[[0-9;]*m)*(?:\r?\n|$)|--- [^\r\n]+\r?\n(?:\x1b\[[0-9;]*m)*\+\+\+ [^\r\n]+(?:\r?\n|$))/;
const COLORED_HUNK_LINE_RE =
  /^(?:\x1b\[[0-9;]*m)*(@{2,})((?: -\d+(?:,\d+)?)+) \+\d+(?:,\d+)? \1(?: |(?:\x1b\[[0-9;]*m)*(?:\r?\n|$))/;
const PREFIXED_GIT_DIFF_HEADER_RE =
  /^[^\r\n\x1b]{1,32}(?:\x1b\[[0-9;]*m)?diff --(?:git|cc|combined) /m;

const NOISY_DIFF_PATH_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|[^/]+\.min\.(?:js|css)|[^/]+\.map)$/;

/**
 * How the patch in a body is decorated:
 * - `plain`: byte-exact, so CRLF and literal ESC bytes are patch content.
 * - `colored`: wrapped in Git's color codes, which cannot be told apart from literal ESC payload bytes.
 * - `prefixed`: every line carries a `--line-prefix`, so it is not a patch that can be folded.
 */
export type GitDiffKind = "plain" | "colored" | "prefixed";

/** A colored header counts only when a complete, valid Git diff metadata or hunk line follows it. */
function hasColoredGitDiff(body: string): boolean {
  if (!COLORED_GIT_DIFF_HEADER_RE.test(body)) return false;
  for (const header of body.matchAll(COLORED_HEADER_LINE_RE)) {
    const afterHeader = body.slice(header.index + header[0].length);
    if (COLORED_META_LINE_RE.test(afterHeader)) return true;
    const hunk = COLORED_HUNK_LINE_RE.exec(afterHeader);
    // `@@@ -a -b +c @@@`: one `@` more than there are parent ranges.
    if (hunk && hunk[1].length - 1 === hunk[2].trim().split(" ").length) return true;
  }
  return false;
}

function hasPrefixedGitDiff(body: string, segments: readonly CommandSegment[]): boolean {
  const hasNamedPrefix = extractGitLinePrefixes(segments).some((prefix) => {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped}(?:\\x1b\\[[0-9;]*m)?diff --(?:git|cc|combined) `, "m").test(
      body,
    );
  });
  return (
    hasNamedPrefix ||
    (segments.some((s) => s.exe === "git") && PREFIXED_GIT_DIFF_HEADER_RE.test(body))
  );
}

/** Classify a raw body, before terminal cleanup. A prefix is looked for only when the header is neither plain nor colored. */
export function detectGitDiff(
  body: string,
  segments: readonly CommandSegment[],
): GitDiffKind | null {
  if (GIT_DIFF_HEADER_RE.test(body)) return "plain";
  if (hasColoredGitDiff(body)) return "colored";
  return hasPrefixedGitDiff(body, segments) ? "prefixed" : null;
}

interface DiffSection {
  readonly path: string;
  readonly fileHeader: string;
  readonly hunks: readonly string[];
  readonly rawText: string;
  readonly added: number;
  readonly removed: number;
  readonly noisy: boolean;
}

const stripCr = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line);

function trimTrailingLf(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end--;
  return text.slice(0, end);
}

/**
 * Fold oversized `git diff` / `git show` outputs BEFORE any generic line deduplication,
 * preserving exact trailing blank context lines (`" "`), exact hunk counts (including `+--- ` / `-+++ `),
 * and allocating preview budget at complete-hunk granularity.
 */
export function foldLargeGitDiff(
  text: string,
  maxDiffChars: number,
  prefixes: DiffPrefixes = {},
): { text: string; folded: boolean } {
  if (text.length <= maxDiffChars || !GIT_DIFF_HEADER_RE.test(text)) {
    return { text, folded: false };
  }

  // Split diff sections ONLY at start-of-stream or after LF (`\n`), never after embedded CR (`\r`) inside added lines.
  const parts = text.split(/(?<=\n)(?=diff --(?:git|cc|combined) )/);
  let preamble = "";
  const sections: DiffSection[] = [];

  for (const part of parts) {
    if (!/^diff --(?:git|cc|combined) /.test(part)) {
      preamble += part;
      continue;
    }
    // Only strip trailing LF record terminators, NEVER trailing CR (valid CRLF patch content)
    // or trailing spaces (valid blank diff context lines " ").
    const rawText = trimTrailingLf(part);
    const lines = rawText.split("\n");

    let added = 0;
    let removed = 0;
    const headerLines: string[] = [];
    const hunks: string[] = [];
    let curHunk: string[] | null = null;
    let parentCount = 1;

    for (const rawLine of lines) {
      const line = stripCr(rawLine);
      const hunkMatch = /^(@{2,}) /.exec(line);
      if (hunkMatch) {
        if (curHunk) hunks.push(curHunk.join("\n"));
        curHunk = [rawLine];
        // Unified diff `@@ ` has 1 marker column; combined N-parent diff (`@@@ `, `@@@@ `, ...) has N marker columns.
        parentCount = hunkMatch[1].length - 1;
      } else if (curHunk) {
        curHunk.push(rawLine);
        if (parentCount >= 2) {
          const markers = line.slice(0, parentCount);
          if (markers.includes("+")) added++;
          if (markers.includes("-")) removed++;
        } else {
          // Inside a unified hunk, every non-empty line must start with `+`, `-`, ` `, or `\`.
          // Any other leading marker (e.g. `--word-diff=plain` or `--output-indicator-new=X`) makes
          // unified +/- counting invalid -> preserve the entire diff verbatim.
          if (line.length > 0 && !/^[ +\-\\]/.test(line)) {
            return { text, folded: false };
          }
          // Every leading '+' is an addition and '-' is a deletion (even `+--- ` / `-+++ `).
          if (line.startsWith("+")) added++;
          else if (line.startsWith("-")) removed++;
        }
      } else {
        headerLines.push(rawLine);
      }
    }
    if (curHunk) hunks.push(curHunk.join("\n"));

    const filePath = resolveDiffPath(headerLines.map(stripCr), prefixes);
    sections.push({
      path: filePath,
      fileHeader: headerLines.join("\n"),
      hunks,
      rawText,
      added,
      removed,
      noisy: NOISY_DIFF_PATH_RE.test(filePath),
    });
  }

  if (sections.length === 0) {
    return { text, folded: false };
  }

  const cleanPreamble = trimTrailingLf(preamble);
  const headerLine = `[git diff summary: ${sections.length} file${sections.length === 1 ? "" : "s"}]`;
  const allStatLines = sections.map(
    (s) =>
      `  ${s.path} (+${s.added}/-${s.removed}, ${s.hunks.length} hunk${s.hunks.length === 1 ? "" : "s"}${s.noisy ? ", lock/generated" : ""})`,
  );

  // Reserve room for the omission footer so summary + kept hunks + omission footer strictly fit maxDiffChars.
  const omitFooterReserve = Math.min(200, Math.max(80, Math.floor(maxDiffChars * 0.25)));
  const summaryBudget = Math.max(headerLine.length, maxDiffChars - omitFooterReserve - 2);
  const summaryParts: string[] = [];
  let preambleOmitted = false;
  if (cleanPreamble.length > 0) {
    if (cleanPreamble.length + headerLine.length + 1 <= summaryBudget) {
      summaryParts.push(cleanPreamble);
    } else {
      preambleOmitted = true;
      const preNote = `[... preamble/commit header omitted (${cleanPreamble.length}c)]`;
      if (preNote.length + headerLine.length + 1 <= summaryBudget) {
        summaryParts.push(preNote);
      }
    }
  }
  summaryParts.push(headerLine);
  let summaryLen = summaryParts.join("\n").length;

  let listedStats = 0;
  for (let i = 0; i < allStatLines.length; i++) {
    const remAfter = allStatLines.length - (i + 1);
    const overflowReserve =
      remAfter > 0 ? `\n  ... and ${remAfter} more files (+99999/-99999)`.length : 0;
    const candidateLine = allStatLines[i];
    if (summaryLen + 1 + candidateLine.length + overflowReserve <= summaryBudget) {
      summaryParts.push(candidateLine);
      summaryLen += 1 + candidateLine.length;
      listedStats++;
    } else {
      break;
    }
  }
  if (listedStats < sections.length) {
    const remSections = sections.slice(listedStats);
    const remAdd = remSections.reduce((a, s) => a + s.added, 0);
    const remDel = remSections.reduce((a, s) => a + s.removed, 0);
    const moreLine = `  ... and ${remSections.length} more file${remSections.length === 1 ? "" : "s"} (+${remAdd}/-${remDel})`;
    if (summaryLen + 1 + moreLine.length <= summaryBudget) {
      summaryParts.push(moreLine);
    }
  }
  const summary = summaryParts.join("\n");

  const kept: string[] = [];
  const omitted: string[] = [];
  const contentBudget = Math.max(summary.length, maxDiffChars - omitFooterReserve - 2);
  let used = summary.length + 2;

  const ordered = [...sections.filter((s) => !s.noisy), ...sections.filter((s) => s.noisy)];

  for (const sec of ordered) {
    if (sec.noisy && sec.rawText.length > 1_200) {
      omitted.push(`${sec.path} (${sec.rawText.length}c, lock/generated)`);
      continue;
    }
    if (used + sec.rawText.length + 2 <= contentBudget) {
      kept.push(sec.rawText);
      used += sec.rawText.length + 2;
      continue;
    }
    if (sec.hunks.length > 0) {
      const keptHunks: string[] = [];
      let secUsed = sec.fileHeader.length + 1;
      const omitNoteReserve = `\n[... ${sec.hunks.length} more hunk(s) in ${sec.path} omitted]`
        .length;
      for (const hunk of sec.hunks) {
        // Skip oversized hunks rather than stopping early so later smaller hunks still fit in budget.
        if (used + secUsed + hunk.length + omitNoteReserve + 2 <= contentBudget) {
          keptHunks.push(hunk);
          secUsed += hunk.length + 1;
        }
      }
      if (keptHunks.length > 0) {
        const omitHunks = sec.hunks.length - keptHunks.length;
        const partial =
          omitHunks > 0
            ? `${sec.fileHeader}\n${keptHunks.join("\n")}\n[... ${omitHunks} more hunk(s) in ${sec.path} omitted]`
            : `${sec.fileHeader}\n${keptHunks.join("\n")}`;
        kept.push(partial);
        used += partial.length + 2;
        if (omitHunks > 0) {
          omitted.push(`${sec.path} (${omitHunks}/${sec.hunks.length} hunks omitted)`);
        }
        continue;
      }
    }
    omitted.push(`${sec.path} (${sec.rawText.length}c)`);
  }

  if (omitted.length === 0 && !preambleOmitted) {
    return { text, folded: false };
  }

  const outParts = [summary];
  if (kept.length > 0) outParts.push(kept.join("\n\n"));

  if (omitted.length > 0) {
    const bodySoFar = outParts.join("\n\n");
    const availForOmit = Math.max(0, maxDiffChars - bodySoFar.length - 2);
    const omitPrefix = `[... omitted ${omitted.length} file diff(s) over ${maxDiffChars}c budget`;
    let omitLine = `${omitPrefix}: ${omitted.join(", ")}]`;
    if (omitLine.length > availForOmit) {
      const shown: string[] = [];
      for (let i = 0; i < omitted.length; i++) {
        const rem = omitted.length - (i + 1);
        const tail = rem > 0 ? ` (+${rem} more)]` : "]";
        const piece = shown.length === 0 ? `: ${omitted[i]}` : `, ${omitted[i]}`;
        if (
          `${omitPrefix}${shown.length > 0 ? `: ${shown.join(", ")}` : ""}${piece}${tail}`.length <=
          availForOmit
        ) {
          shown.push(omitted[i]);
        } else {
          break;
        }
      }
      if (shown.length > 0) {
        const rem = omitted.length - shown.length;
        omitLine = `${omitPrefix}: ${shown.join(", ")}${rem > 0 ? ` (+${rem} more)` : ""}]`;
      } else if (`${omitPrefix}]`.length <= availForOmit) {
        omitLine = `${omitPrefix}]`;
      } else {
        omitLine = `[... ${omitted.length} diff(s) omitted]`;
      }
    }
    outParts.push(omitLine);
  }

  let foldedText = outParts.join("\n\n");
  if (foldedText.length > maxDiffChars) {
    foldedText = `${sliceHeadSafe(foldedText, Math.max(0, maxDiffChars - 1))}…`;
  }
  return { text: foldedText, folded: true };
}
