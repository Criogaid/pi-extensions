import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  distillCodemodeOutput,
  hasCompleteMarkerSequenceAcrossRuns,
  parseCallerMaxOutputTokens,
} from "../../core/codemode-unwrap.ts";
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
  transformContiguousTextRuns,
} from "../tool-content.ts";

const CODEMODE_STANDALONE_HEADER_RE =
  /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

/** Distills direct shell results and unwraps top-level codemode results. */
export function registerToolResultDistill(
  pi: ExtensionAPI,
  state: DistillState,
  getSessionConfig: (cwd?: string) => ShellDistillConfig,
): void {
  pi.on("tool_result", (event, ctx) => {
    const toolName = event.toolName;
    if (toolName !== "bash" && toolName !== "powershell" && toolName !== "codemode")
      return undefined;
    const config = getSessionConfig(ctx?.isProjectTrusted?.() ? ctx.cwd : undefined);
    if (!config.enabled) return undefined;

    // 1. Direct bash / powershell (and direct Action Fusion `then_run`).
    // Never mutate nested calls whose execution started inside `codemode` (even if parent cancelled early).
    if (toolName === "bash" || toolName === "powershell") {
      const nestedRootId =
        state.codemodeRootByCallId.get(event.toolCallId) ??
        (event.parentToolCallId !== undefined
          ? state.codemodeRootByCallId.get(event.parentToolCallId)
          : undefined);
      if (nestedRootId !== undefined) {
        const nestedCmd =
          isRecord(event.input) && typeof event.input.command === "string"
            ? event.input.command
            : undefined;
        const segments = nestedCmd === undefined ? [] : parseCommandSegments(nestedCmd);
        if (
          classifyFileInspection(segments) !== null ||
          isReadingSpillFile(segments, config.spillDir, state.advertisedBackupPaths)
        ) {
          state.codemodeFileInspectionRoots.add(nestedRootId);
        }
        return undefined;
      }

      const content = event.content;
      if (!Array.isArray(content) || content.length === 0) return undefined;

      const command =
        isRecord(event.input) && typeof event.input.command === "string"
          ? event.input.command
          : undefined;
      const rawFullPath = extractFullOutputPath(event.details);
      const existingFullPath =
        rawFullPath && isReadableRegularFile(rawFullPath) ? rawFullPath : undefined;

      const transformed = transformContiguousTextRuns(content, (joined) => {
        const distilled = distillShellOutput(joined, {
          command,
          isError: event.isError,
          maxDiffChars: config.maxDiffChars,
          maxGrepChars: config.maxGrepChars,
          maxLineChars: config.maxLineChars,
          spillDir: config.spillDir,
          extraSpillPaths: state.advertisedBackupPaths,
        });
        if (!distilled.changed) {
          return { text: joined, changed: false };
        }

        // Lossless ANSI/CR normalization: apply silently without adding a notice that inflates short outputs.
        if (!distilled.lossy) {
          return { text: distilled.text, changed: true };
        }

        // Lossy transformation: refuse when payload contains lone UTF-16 surrogates (which neither
        // our UTF-8 spill file nor a host UTF-8 full-output backup can preserve without U+FFFD loss).
        if (!joined.isWellFormed()) {
          return { text: joined, changed: false };
        }
        // Only reuse host `details.fullOutputPath` when the file on disk actually contains the raw body
        // (ignoring any appended Pi truncation/exit footer); otherwise spill a fresh backup so discarded lines are never lost.
        const bodyToVerify = stripShellFooter(joined);
        const verifiedFullPath =
          existingFullPath && fileContainsBody(existingFullPath, bodyToVerify)
            ? existingFullPath
            : undefined;
        const plannedPath = verifiedFullPath ?? planSpillPath(toolName, config.spillDir);
        const savedPct = Math.round(
          ((distilled.originalChars - distilled.distilledChars) / distilled.originalChars) * 100,
        );
        const notice = `\n[distilled ${distilled.stages.join("+")}: ${distilled.originalChars}→${distilled.distilledChars} chars (-${savedPct}%); raw: ${plannedPath}]`;
        const finalText = `${distilled.text}${notice}`;

        // Only commit if the final delivered text (including notice & raw path) actually reduces size.
        if (finalText.length >= joined.length) {
          return { text: joined, changed: false };
        }
        if (!verifiedFullPath && !writePlannedSpill(plannedPath, joined, config.spillDir)) {
          return { text: joined, changed: false };
        }
        state.advertisedBackupPaths.add(normalizeSpillPathKey(plannedPath));
        return { text: finalText, changed: true };
      });

      recordToolStat(
        state.stats,
        toolName,
        transformed.originalChars,
        transformed.finalChars,
        transformed.changed,
      );
      if (!transformed.changed) return undefined;

      // Preserve host structuredContent untouched so programmatic callers never receive display summaries.
      return {
        content: transformed.content,
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      };
    }

    // 2. Top-level `codemode` only: unwrap JSON-escaped multiline blocks in place around image boundaries.
    // Skip when invoked as a nested child tool (e.g. `batch -> codemode`) so parent JSON contracts stay intact.
    if (config.unwrapCodemode && !event.parentToolCallId) {
      const content = event.content;
      if (!Array.isArray(content) || content.length === 0) return undefined;

      const code =
        isRecord(event.input) && typeof event.input.code === "string"
          ? event.input.code
          : undefined;
      const callerMaxOutputTokens = parseCallerMaxOutputTokens(code);
      const rawFullPath = extractFullOutputPath(event.details);
      const fullOutputPath =
        rawFullPath && isReadableRegularFile(rawFullPath) ? rawFullPath : undefined;
      // Remember if Pi emitted a standalone `Script completed\nWall time ...\nOutput:\n` header block so we can
      // re-separate it after distillation (preserving identical full-payload budget checks with replay while
      // letting `codemodeRenderers.renderResult` hide the header in collapsed previews).
      const standaloneHeaderText =
        content.length > 1 &&
        isTextBlock(content[0]) &&
        CODEMODE_STANDALONE_HEADER_RE.test(content[0].text)
          ? content[0].text
          : undefined;

      const hasImages = content.some((b) => !isTextBlock(b));
      let allowPartialMarkerSequence = false;
      if (hasImages) {
        const textRuns: string[] = [];
        for (let i = 0; i < content.length; ) {
          if (!isTextBlock(content[i])) {
            i++;
            continue;
          }
          const parts: string[] = [];
          while (i < content.length) {
            const cur = content[i];
            if (!isTextBlock(cur)) break;
            parts.push(cur.text);
            i++;
          }
          textRuns.push(parts.join(""));
        }
        allowPartialMarkerSequence = hasCompleteMarkerSequenceAcrossRuns(textRuns);
      }
      // Share one spill file across all contiguous text runs (even separated by image blocks) in this tool_result.
      const spillBatch = createSpillBatch("codemode-shell", config.spillDir);

      const skipShellDistill = state.codemodeFileInspectionRoots.has(event.toolCallId);
      const transformed = transformContiguousTextRuns(content, (joined, runIndex) => {
        const distilled = distillCodemodeOutput(joined, {
          // Only attempt fullOutputPath recovery on the first run when no image blocks complicate boundaries.
          fullOutputPath: runIndex === 0 && !hasImages ? fullOutputPath : undefined,
          callerMaxOutputTokens,
          maxOutputChars: config.maxCodemodeChars,
          maxDiffChars: config.maxDiffChars,
          maxGrepChars: config.maxGrepChars,
          maxLineChars: config.maxLineChars,
          spillDir: config.spillDir,
          spillBatch,
          allowPartialMarkerSequence,
          skipShellDistill,
        });
        return { text: distilled.text, changed: distilled.changed };
      });

      recordToolStat(
        state.stats,
        "codemode",
        transformed.originalChars,
        transformed.finalChars,
        transformed.changed,
      );
      if (!transformed.changed) return undefined;

      let outContent = transformed.content;
      if (
        standaloneHeaderText &&
        outContent.length > 0 &&
        isTextBlock(outContent[0]) &&
        outContent[0].text.length > standaloneHeaderText.length &&
        outContent[0].text.startsWith(standaloneHeaderText)
      ) {
        outContent = [
          { type: "text", text: standaloneHeaderText },
          { type: "text", text: outContent[0].text.slice(standaloneHeaderText.length) },
          ...outContent.slice(1),
        ];
      }

      // Preserve host structuredContent untouched so Pi does not delete it when applying display-only unwrapping.
      return {
        content: outContent,
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      };
    }

    return undefined;
  });
}
