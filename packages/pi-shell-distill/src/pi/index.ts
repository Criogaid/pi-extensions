import { resolve } from "node:path";
import {
  type ExtensionAPI,
  getAgentDir,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { readPluginConfig } from "../generated/config.ts";
import {
  distillCodemodeOutput,
  hasCompleteMarkerSequenceAcrossRuns,
  parseCallerMaxOutputTokens,
} from "../core/codemode-unwrap.ts";
import { classifyFileInspection } from "../core/command/classify.ts";
import { parseCommandSegments } from "../core/command/segments.ts";
import { isReadingSpillFile, normalizeSpillPathKey } from "../core/command/spill-read.ts";
import {
  DEFAULT_MAX_DIFF_CHARS,
  DEFAULT_MAX_GREP_CHARS,
  DEFAULT_MAX_LINE_CHARS,
  distillShellOutput,
} from "../core/shell-distill.ts";
import { stripShellFooter } from "../core/shell-footer.ts";
import {
  createSpillBatch,
  fileContainsBody,
  isReadableRegularFile,
  planSpillPath,
  writePlannedSpill,
} from "../core/spill.ts";

export interface ShellDistillConfig {
  readonly enabled: boolean;
  readonly unwrapCodemode: boolean;
  readonly maxDiffChars: number;
  readonly maxGrepChars: number;
  readonly maxLineChars: number;
  readonly maxCodemodeChars: number;
  readonly spillDir?: string;
}

const DEFAULT_CONFIG: ShellDistillConfig = {
  enabled: true,
  unwrapCodemode: true,
  maxDiffChars: DEFAULT_MAX_DIFF_CHARS,
  maxGrepChars: DEFAULT_MAX_GREP_CHARS,
  maxLineChars: DEFAULT_MAX_LINE_CHARS,
  maxCodemodeChars: 38_000,
};

interface ToolStat {
  calls: number;
  changedCalls: number;
  originalChars: number;
  distilledChars: number;
}

export interface DistillSessionStats {
  readonly byTool: Record<string, ToolStat>;
}

type ToolContentBlock = ToolResultEvent["content"][number];
type TextContentBlock = Extract<ToolContentBlock, { type: "text" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTextBlock(block: ToolContentBlock): block is TextContentBlock {
  return block.type === "text" && typeof block.text === "string";
}

function extractFullOutputPath(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  if (typeof details.fullOutputPath === "string" && details.fullOutputPath.length > 0) {
    return details.fullOutputPath;
  }
  return undefined;
}

function positiveInt(val: unknown, fallback: number, min = 512): number {
  return typeof val === "number" && Number.isFinite(val) && val >= min ? Math.floor(val) : fallback;
}

function parseSettings(cfg: unknown): Partial<ShellDistillConfig> {
  // An explicit project value, even null, replaces global settings wholesale.
  if (!isRecord(cfg)) return {};
  return {
    ...(typeof cfg.enabled === "boolean" ? { enabled: cfg.enabled } : {}),
    ...(typeof cfg.unwrapCodemode === "boolean" ? { unwrapCodemode: cfg.unwrapCodemode } : {}),
    ...(cfg.maxDiffChars !== undefined
      ? { maxDiffChars: positiveInt(cfg.maxDiffChars, DEFAULT_CONFIG.maxDiffChars) }
      : {}),
    ...(cfg.maxGrepChars !== undefined
      ? { maxGrepChars: positiveInt(cfg.maxGrepChars, DEFAULT_CONFIG.maxGrepChars) }
      : {}),
    ...(cfg.maxLineChars !== undefined
      ? { maxLineChars: positiveInt(cfg.maxLineChars, DEFAULT_CONFIG.maxLineChars) }
      : {}),
    ...(cfg.maxCodemodeChars !== undefined
      ? {
          maxCodemodeChars: positiveInt(
            cfg.maxCodemodeChars,
            DEFAULT_CONFIG.maxCodemodeChars,
            2_000,
          ),
        }
      : {}),
  };
}

function readConfig(baseDir: string): Partial<ShellDistillConfig> | undefined {
  return readPluginConfig({
    baseDir,
    plugin: "pi-shell-distill",
    legacyFile: resolve(baseDir, "settings.json"),
    legacyKey: "shellDistill",
    parse: parseSettings,
    canMigrate(value) {
      if (!isRecord(value)) return false;
      // Keep legacy settings if parsing would drop, default or round any field.
      const parsed: Record<string, unknown> = parseSettings(value);
      return Object.entries(value).every(
        ([key, field]) => Object.hasOwn(parsed, key) && parsed[key] === field,
      );
    },
  });
}

export function loadSettingsConfig(trustedCwd?: string): Partial<ShellDistillConfig> {
  const project = trustedCwd ? readConfig(resolve(trustedCwd, ".pi")) : undefined;
  return project ?? readConfig(getAgentDir()) ?? {};
}

/**
 * Transform contiguous runs of text blocks in place so non-text blocks (e.g. images)
 * keep their exact position and adjacent text boundaries.
 */
function transformContiguousTextRuns(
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

function formatDeltaSummary(orig: number, dist: number, includeSavedWord: boolean): string {
  const saved = orig - dist;
  const pct = orig > 0 ? Math.round((Math.abs(saved) / orig) * 100) : 0;
  const approxTok = Math.round(Math.abs(saved) / 4);
  if (saved >= 0) {
    return `${orig}→${dist} chars (-${pct}%, ~${approxTok} tok${includeSavedWord ? " saved" : ""})`;
  }
  return `${orig}→${dist} chars (+${pct}%, ~+${approxTok} tok${includeSavedWord ? " added" : ""})`;
}

const CODEMODE_STANDALONE_HEADER_RE =
  /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

/**
 * Register the deterministic `tool_result` distillation hooks and `/distill-stats` command.
 */
export function registerShellDistill(
  pi: ExtensionAPI,
  overrides: Partial<ShellDistillConfig> = {},
): { readonly stats: DistillSessionStats } {
  const configByCwd = new Map<string, ShellDistillConfig>();
  const getSessionConfig = (cwd?: string): ShellDistillConfig => {
    const key = cwd ? resolve(cwd) : "";
    const cached = configByCwd.get(key);
    if (cached !== undefined) return cached;
    const resolved: ShellDistillConfig = {
      ...DEFAULT_CONFIG,
      ...loadSettingsConfig(cwd),
      ...overrides,
    };
    configByCwd.set(key, resolved);
    return resolved;
  };

  // Inherit codemode membership at tool_execution_start so cancellation of a parent
  // codemode before a child bash completes never misclassifies the child as a direct call.
  // Track roots with file inspections so embedded shell text can unwrap without being folded.
  const codemodeRootByCallId = new Map<string, string>();
  const codemodeFileInspectionRoots = new Set<string>();
  // Track every raw backup path advertised in a distillation notice (including reused host `fullOutputPath`
  // files outside `spillDir`) so retrieving or grepping them never re-distills or creates a second spill.
  const advertisedBackupPaths = new Set<string>();
  const stats: DistillSessionStats = { byTool: {} };

  const record = (
    toolName: string,
    originalChars: number,
    finalChars: number,
    changed: boolean,
  ) => {
    const entry = stats.byTool[toolName] ?? {
      calls: 0,
      changedCalls: 0,
      originalChars: 0,
      distilledChars: 0,
    };
    entry.calls += 1;
    if (changed) entry.changedCalls += 1;
    entry.originalChars += originalChars;
    entry.distilledChars += finalChars;
    stats.byTool[toolName] = entry;
  };

  pi.on("session_start", () => {
    configByCwd.clear();
  });

  pi.on("tool_execution_start", (event) => {
    if (event.toolName === "codemode") {
      const rootId =
        event.parentToolCallId !== undefined
          ? (codemodeRootByCallId.get(event.parentToolCallId) ?? event.toolCallId)
          : event.toolCallId;
      codemodeRootByCallId.set(event.toolCallId, rootId);
    } else if (event.parentToolCallId !== undefined) {
      const rootId = codemodeRootByCallId.get(event.parentToolCallId);
      if (rootId !== undefined) {
        codemodeRootByCallId.set(event.toolCallId, rootId);
      }
    }
  });

  pi.on("tool_execution_end", (event) => {
    codemodeRootByCallId.delete(event.toolCallId);
    codemodeFileInspectionRoots.delete(event.toolCallId);
  });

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
        codemodeRootByCallId.get(event.toolCallId) ??
        (event.parentToolCallId !== undefined
          ? codemodeRootByCallId.get(event.parentToolCallId)
          : undefined);
      if (nestedRootId !== undefined) {
        const nestedCmd =
          isRecord(event.input) && typeof event.input.command === "string"
            ? event.input.command
            : undefined;
        const segments = nestedCmd === undefined ? [] : parseCommandSegments(nestedCmd);
        if (
          classifyFileInspection(segments) !== null ||
          isReadingSpillFile(segments, config.spillDir, advertisedBackupPaths)
        ) {
          codemodeFileInspectionRoots.add(nestedRootId);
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
          extraSpillPaths: advertisedBackupPaths,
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
        advertisedBackupPaths.add(normalizeSpillPathKey(plannedPath));
        return { text: finalText, changed: true };
      });

      record(toolName, transformed.originalChars, transformed.finalChars, transformed.changed);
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

      const skipShellDistill = codemodeFileInspectionRoots.has(event.toolCallId);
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

      record("codemode", transformed.originalChars, transformed.finalChars, transformed.changed);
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

  pi.registerCommand("distill-stats", {
    description: "Show pi-shell-distill session token-saving statistics",
    handler: async (_args, ctx) => {
      const entries = Object.entries(stats.byTool);
      if (entries.length === 0) {
        ctx.ui.notify("pi-shell-distill: no shell or codemode tool results recorded yet.", "info");
        return;
      }
      let totalOrig = 0;
      let totalDist = 0;
      const lines = entries.map(([name, s]) => {
        totalOrig += s.originalChars;
        totalDist += s.distilledChars;
        return `${name}: ${s.changedCalls}/${s.calls} distilled, ${formatDeltaSummary(s.originalChars, s.distilledChars, false)}`;
      });
      lines.push(`TOTAL: ${formatDeltaSummary(totalOrig, totalDist, true)}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  return { stats };
}
