import { cleanTerminalTextDetailed, stripAnsiOnly } from "./ansi.ts";
import {
  classifyFileInspection,
  isCompilerSegment,
  isGoTestJsonCommand,
  isTestSegment,
  requestsFormattedGrep,
} from "./command/classify.ts";
import {
  extractGitDiffPrefixes,
  gitCommandDisablesColor,
  gitCommandUsesNonStandardDiff,
  gitSubcommandArgs,
} from "./command/git.ts";
import { parseCommandSegments } from "./command/segments.ts";
import { isReadingSpillFile } from "./command/spill-read.ts";
import { splitShellFooter } from "./shell-footer.ts";
import { collapseBuildProgress } from "./stages/build-progress.ts";
import { detectGitDiff, foldLargeGitDiff } from "./stages/git-diff.ts";
import { foldLargeGrepOutput } from "./stages/grep-fold.ts";
import { collapseRepeatedLines } from "./stages/repeat-lines.ts";
import { collapseTestLogFloods } from "./stages/test-logs.ts";
import { distillTestLines, hasStrongTestRunnerOutput } from "./stages/test-runner.ts";
import { capWideLines } from "./stages/wide-lines.ts";

export interface ShellDistillOptions {
  readonly command?: string;
  readonly isError?: boolean;
  readonly maxDiffChars?: number;
  readonly maxGrepChars?: number;
  readonly maxLineChars?: number;
  readonly minInputChars?: number;
  readonly minSaveChars?: number;
  readonly minSaveRatio?: number;
  /** Optional configured spill directory; commands reading files inside it bypass lossy distillation. */
  readonly spillDir?: string;
  /** Optional normalized paths of host-reused backup files previously advertised in notices. */
  readonly extraSpillPaths?: ReadonlySet<string>;
}

export interface ShellDistillResult {
  readonly text: string;
  readonly changed: boolean;
  /** True when information was omitted/folded (including bare-CR overwrites) and requires a raw backup path. */
  readonly lossy: boolean;
  readonly originalChars: number;
  readonly distilledChars: number;
  readonly stages: readonly string[];
}

export const DEFAULT_MAX_DIFF_CHARS = 8_192;
export const DEFAULT_MAX_GREP_CHARS = 10_240;
export const DEFAULT_MAX_LINE_CHARS = 2_000;
const DEFAULT_MIN_INPUT_CHARS = 400;
const DEFAULT_MIN_SAVE_CHARS = 120;
const DEFAULT_MIN_SAVE_RATIO = 0.12;

function verbatim(text: string): ShellDistillResult {
  return {
    text,
    changed: false,
    lossy: false,
    originalChars: text.length,
    distilledChars: text.length,
    stages: [],
  };
}

/**
 * Deterministically distill noisy shell/test/build/diff/grep output while preserving
 * error diagnostics, patch integrity, exit codes, and summary information.
 */
export function distillShellOutput(
  rawText: string,
  options: ShellDistillOptions = {},
): ShellDistillResult {
  const originalChars = rawText.length;
  const minInputChars = options.minInputChars ?? DEFAULT_MIN_INPUT_CHARS;
  const minSaveChars = options.minSaveChars ?? DEFAULT_MIN_SAVE_CHARS;
  const minSaveRatio = options.minSaveRatio ?? DEFAULT_MIN_SAVE_RATIO;
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;
  const maxGrepChars = options.maxGrepChars ?? DEFAULT_MAX_GREP_CHARS;
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;

  const segments = options.command ? parseCommandSegments(options.command) : [];

  // Never re-distill file-inspection commands reading back a spilled raw log (breaks circular raw-path loops).
  if (isReadingSpillFile(segments, options.spillDir, options.extraSpillPaths)) {
    return verbatim(rawText);
  }

  // Preserve formatted search output and any NUL-delimited stream (`\0` records) byte-for-byte before ANSI cleanup
  // or wide-line capping can alter colors or offsets.
  if (
    segments.some((s) => s.unresolvedWrapper || requestsFormattedGrep(s)) ||
    rawText.includes("\0")
  ) {
    return verbatim(rawText);
  }

  // Extract host truncation / exit-status footer from RAW input BEFORE terminal cleanup so
  // CRLF and LF footers are always reattached byte-for-byte verbatim.
  const { body: rawBody, footer } = splitShellFooter(rawText);

  // Color-only / non-standard git diff formats (`--word-diff=color`, `--color-words`, `--output-indicator-*`, `--line-prefix`)
  // must stay verbatim even when piped through `tail`/`head` without a `diff --git` header so ANSI edit boundaries are never lost.
  if (gitCommandUsesNonStandardDiff(segments)) return verbatim(rawText);

  // Detected on the raw body, because terminal cleanup would drop CRLF and ESC bytes that belong to the patch.
  const gitDiff = detectGitDiff(rawBody, segments);

  const stages: string[] = [];
  let body: string;
  if (
    gitDiff === "plain" ||
    gitDiff === "prefixed" ||
    gitCommandDisablesColor(segments, gitDiff === "colored")
  ) {
    // When `git diff`/`git show`/`git log` disables colors (including `--no-color`, `git show HEAD:plain`
    // blob reads, or non-TTY default `auto`), any ESC bytes in stdout are literal content and must never be stripped.
    body = rawBody;
  } else if (gitDiff === "colored") {
    body = stripAnsiOnly(rawBody);
    if (body !== rawBody) {
      stages.push("ansi_diff");
    }
  } else {
    const cleanRes = cleanTerminalTextDetailed(rawBody);
    body = cleanRes.text;
    if (cleanRes.changed) {
      // `git log` / `git show` with `--color=always` can mix Git color codes with literal ESC bytes in commit
      // messages or blobs, so stripping ANSI on those commands is lossy (requires raw backup or stays verbatim).
      const isGitLogOrShow = segments.some((s) => {
        if (s.exe !== "git") return false;
        const sub = gitSubcommandArgs(s.args)[0]?.toLowerCase();
        return sub === "log" || sub === "show";
      });
      stages.push(
        cleanRes.hadCrOverwrite
          ? "cr_overwrite"
          : isGitLogOrShow && rawBody.includes("\x1b")
            ? "ansi_git"
            : "ansi_cr",
      );
    }
  }

  if (body.length + footer.length < minInputChars && stages.length === 0) {
    return verbatim(rawText);
  }

  let nextBody: string;
  // 1. Format-specific pass FIRST: if this is a unified/combined git diff, NEVER run generic
  // repeat-line / wide-line collapsing or CRLF stripping on it, so patches stay valid.
  if (gitDiff !== null) {
    const diff =
      gitDiff === "prefixed"
        ? { text: body, folded: false }
        : foldLargeGitDiff(body, maxDiffChars, extractGitDiffPrefixes(segments));
    if (diff.folded) {
      nextBody = diff.text;
      stages.push("git_diff");
    } else {
      nextBody = body;
    }
  } else {
    let lines = body.split("\n");

    const hasExplicitTestCmd = segments.some((s) => isTestSegment(s));
    const hasCompilerCmd = segments.some((s) => isCompilerSegment(s));
    const fileInspection = classifyFileInspection(segments);

    const isTestCmd =
      hasExplicitTestCmd ||
      (fileInspection === null && !hasCompilerCmd && hasStrongTestRunnerOutput(lines));
    const grepFold =
      isTestCmd || hasCompilerCmd || fileInspection === "read"
        ? null
        : foldLargeGrepOutput(lines, maxGrepChars);
    if (grepFold !== null) {
      nextBody = grepFold;
      stages.push("grep_fold");
    } else {
      const prog = collapseBuildProgress(lines);
      if (prog.collapsed > 0) {
        lines = prog.lines;
        stages.push("build_progress");
      }

      if (isTestCmd) {
        const tlogs = collapseTestLogFloods(lines);
        if (tlogs.collapsed > 0) {
          lines = tlogs.lines;
          stages.push("test_logs");
        }
        const tst = distillTestLines(lines, Boolean(options.isError));
        if (tst.collapsed > 0) {
          lines = tst.lines;
          stages.push("test_runner");
        }
      }

      const isGoTestJsonCmd = isGoTestJsonCommand(segments);
      const rep = collapseRepeatedLines(lines, isGoTestJsonCmd);
      if (rep.collapsed > 0) {
        lines = rep.lines;
        stages.push("repeat_lines");
      }

      const wide = capWideLines(lines, maxLineChars, isGoTestJsonCmd);
      if (wide.capped > 0) {
        lines = wide.lines;
        stages.push("wide_lines");
      }

      nextBody = lines.join("\n");
    }
  }

  const candidate = nextBody + footer;
  const saved = originalChars - candidate.length;
  const ratio = originalChars > 0 ? saved / originalChars : 0;

  // Only pure ANSI/CRLF cleanup without bare-CR overwrites is lossless.
  const onlyLosslessAnsi = stages.length === 1 && stages[0] === "ansi_cr";
  if (!onlyLosslessAnsi && (saved < minSaveChars || ratio < minSaveRatio)) {
    return verbatim(rawText);
  }

  return {
    text: candidate,
    changed: candidate !== rawText,
    lossy: !onlyLosslessAnsi,
    originalChars,
    distilledChars: candidate.length,
    stages,
  };
}
