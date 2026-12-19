import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { hasCompleteMarkerSequenceAcrossRuns } from "../../core/codemode/markers.ts";
import { distillCodemodeOutput, parseCallerMaxOutputTokens } from "../../core/codemode-unwrap.ts";
import { classifyFileInspection } from "../../core/command/classify.ts";
import { parseCommandSegments } from "../../core/command/segments.ts";
import { isReadingSpillFile, normalizeSpillPathKey } from "../../core/command/spill-read.ts";
import { distillShellOutput } from "../../core/shell-distill.ts";
import { stripShellFooter } from "../../core/shell-footer.ts";
import {
  createSpillBatch,
  fileContainsBody,
  isReadableRegularFile,
  planSpillPath,
  writePlannedSpill,
} from "../../core/spill.ts";
import { isRecord } from "../../core/text.ts";
import type { ShellDistillConfig } from "../config.ts";
import { type DistillState, recordToolStat } from "../session-state.ts";
import {
  extractFullOutputPath,
  isTextBlock,
  textRunsOf,
  transformContiguousTextRuns,
} from "../tool-content.ts";

const CODEMODE_STANDALONE_HEADER_RE =
  /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

function stringInput(event: ToolResultEvent, key: string): string | undefined {
  const value = isRecord(event.input) ? event.input[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Replace only the displayed content: Pi drops `structuredContent` from a result that does not carry it along. */
function withContent(
  event: ToolResultEvent,
  content: ToolResultEvent["content"],
): ToolResultEventResult {
  return {
    content,
    ...(event.structuredContent !== undefined
      ? { structuredContent: event.structuredContent }
      : {}),
  };
}

/** The codemode call that a shell call runs inside, even when that call was cancelled first. */
function codemodeRootOf(event: ToolResultEvent, state: DistillState): string | undefined {
  return (
    state.codemodeRootByCallId.get(event.toolCallId) ??
    (event.parentToolCallId !== undefined
      ? state.codemodeRootByCallId.get(event.parentToolCallId)
      : undefined)
  );
}

/** Direct bash / powershell calls, and direct Action Fusion `then_run`. */
function distillShellResult(
  event: ToolResultEvent,
  config: ShellDistillConfig,
  state: DistillState,
): ToolResultEventResult | undefined {
  const command = stringInput(event, "command");
  const nestedRootId = codemodeRootOf(event, state);
  if (nestedRootId !== undefined) {
    // Never change what a script receives. Only remember that its output may hold file text.
    const segments = command === undefined ? [] : parseCommandSegments(command);
    if (
      classifyFileInspection(segments) !== null ||
      isReadingSpillFile(segments, state.advertisedBackupPaths)
    ) {
      state.codemodeFileInspectionRoots.add(nestedRootId);
    }
    return undefined;
  }
  if (event.content.length === 0) return undefined;

  const hostFullPath = extractFullOutputPath(event.details);
  const transformed = transformContiguousTextRuns(event.content, (joined) => {
    const unchanged = { text: joined, changed: false };
    const distilled = distillShellOutput(joined, {
      command,
      isError: event.isError,
      maxDiffChars: config.maxDiffChars,
      maxGrepChars: config.maxGrepChars,
      maxLineChars: config.maxLineChars,
      extraSpillPaths: state.advertisedBackupPaths,
    });
    if (!distilled.changed) return unchanged;

    // Lossless ANSI/CR normalization: apply silently without adding a notice that inflates short outputs.
    if (!distilled.lossy) return { text: distilled.text, changed: true };

    // Lossy transformation: refuse when payload contains lone UTF-16 surrogates (which neither
    // our UTF-8 spill file nor a host UTF-8 full-output backup can preserve without U+FFFD loss).
    if (!joined.isWellFormed()) return unchanged;

    // Only reuse host `details.fullOutputPath` when the file on disk actually contains the raw body
    // (ignoring any appended Pi truncation/exit footer); otherwise spill a fresh backup so discarded lines are never lost.
    const verifiedFullPath =
      hostFullPath && fileContainsBody(hostFullPath, stripShellFooter(joined))
        ? hostFullPath
        : undefined;
    const plannedPath = verifiedFullPath ?? planSpillPath(event.toolName);
    const savedPct = Math.round(
      ((distilled.originalChars - distilled.distilledChars) / distilled.originalChars) * 100,
    );
    const notice = `\n[distilled ${distilled.stages.join("+")}: ${distilled.originalChars}→${distilled.distilledChars} chars (-${savedPct}%); raw: ${plannedPath}]`;
    const finalText = `${distilled.text}${notice}`;

    // Only commit if the final delivered text (including notice & raw path) actually reduces size.
    if (finalText.length >= joined.length) return unchanged;
    if (!verifiedFullPath && !writePlannedSpill(plannedPath, joined)) return unchanged;
    state.advertisedBackupPaths.add(normalizeSpillPathKey(plannedPath));
    return { text: finalText, changed: true };
  });

  recordToolStat(state.stats, event.toolName, transformed);
  return transformed.changed ? withContent(event, transformed.content) : undefined;
}

/** Top-level `codemode` calls: unwrap JSON-escaped multiline blocks in place around image boundaries. */
function distillCodemodeResult(
  event: ToolResultEvent,
  config: ShellDistillConfig,
  state: DistillState,
): ToolResultEventResult | undefined {
  const { content } = event;
  if (content.length === 0) return undefined;

  const callerMaxOutputTokens = parseCallerMaxOutputTokens(stringInput(event, "code"));
  const hasImages = content.some((b) => !isTextBlock(b));
  const allowPartialMarkerSequence =
    hasImages && hasCompleteMarkerSequenceAcrossRuns(textRunsOf(content));
  // Only recover the full output when no image blocks complicate boundaries.
  const hostFullPath = hasImages ? undefined : extractFullOutputPath(event.details);
  const fullOutputPath =
    hostFullPath && isReadableRegularFile(hostFullPath) ? hostFullPath : undefined;
  // Share one spill file across all contiguous text runs (even separated by image blocks) in this tool_result.
  const spillBatch = createSpillBatch("codemode-shell");
  const skipShellDistill = state.codemodeFileInspectionRoots.has(event.toolCallId);

  const transformed = transformContiguousTextRuns(content, (joined) =>
    distillCodemodeOutput(joined, {
      fullOutputPath,
      callerMaxOutputTokens,
      maxOutputChars: config.maxCodemodeChars,
      maxDiffChars: config.maxDiffChars,
      maxGrepChars: config.maxGrepChars,
      maxLineChars: config.maxLineChars,
      spillBatch,
      allowPartialMarkerSequence,
      skipShellDistill,
    }),
  );
  recordToolStat(state.stats, "codemode", transformed);
  if (!transformed.changed) return undefined;

  // Pi emits its header as a separate block and hides it in collapsed previews. The header was joined with the text
  // after it so budgets count the full payload; split it off again.
  const [header] = content;
  const [first, ...rest] = transformed.content;
  if (
    content.length > 1 &&
    isTextBlock(header) &&
    CODEMODE_STANDALONE_HEADER_RE.test(header.text) &&
    isTextBlock(first) &&
    first.text.length > header.text.length &&
    first.text.startsWith(header.text)
  ) {
    return withContent(event, [
      { type: "text", text: header.text },
      { type: "text", text: first.text.slice(header.text.length) },
      ...rest,
    ]);
  }
  return withContent(event, transformed.content);
}

/** Distills direct shell results and unwraps top-level codemode results. */
export function registerToolResultDistill(
  pi: ExtensionAPI,
  state: DistillState,
  configOf: (ctx: ExtensionContext) => ShellDistillConfig,
): void {
  pi.on("tool_result", (event, ctx) => {
    const { toolName } = event;
    const isShell = toolName === "bash" || toolName === "powershell";
    if (!isShell && toolName !== "codemode") return undefined;
    const config = configOf(ctx);
    if (!config.enabled) return undefined;
    if (isShell) return distillShellResult(event, config, state);
    // A codemode call nested in another tool (e.g. `batch -> codemode`) keeps its parent's JSON contract intact.
    if (!config.unwrapCodemode || event.parentToolCallId) return undefined;
    return distillCodemodeResult(event, config, state);
  });
}
