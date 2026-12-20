/**
 * Override grep: only complete valid UTF-8 rows can carry edit anchors.
 * grep-scope admits paths, grep-candidates selects candidates with rg, grep-search matches
 * them with native JavaScript (core/search), grep-output states the payload and every report
 * fact, and render/grep.ts draws the card. This module owns the schema and execution order.
 * @module pi-hashline-edit/pi
 */

import { resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import {
  displayHash,
  renderOutputPreview,
  renderPlainOutputLine,
  renderToolError,
  renderUnverifiedOutput,
  reportLines,
  splitReport,
} from "../render/cards.ts";
import { shortenHomePath } from "../path.ts";
import { escapeControls } from "../../generated/terminal-text.ts";
import { CONTEXT_SEPARATOR, createAnchorFormatter, ROW_SEPARATOR } from "../anchor-format.ts";
import { CONTEXT_GAP, grepOutput } from "../grep-output.ts";
import { filterExplicitFilesByGlob, resolveSearchPaths } from "../grep-scope.ts";
import { searchFiles } from "../grep-search.ts";
import { toDisplayLines } from "../render/grep.ts";
import { smartIgnoreCase } from "../../core/search-analysis.ts";
import { GREP_FLAGS } from "../../core/search.ts";
import { GREP_CONTEXT_RANGE, POSITIVE_SAFE_INTEGER, STRICT_SAMPLING } from "../schema.ts";
import { callSignal, throwIfCancelled } from "../error-text.ts";
import { reportResult, runTool, type ReportDetails } from "../report.ts";
import { SCRIPT_OUTPUT_SCHEMAS, type GrepScriptOutput } from "../report-schema.ts";
import { MAX_UNNARROWED_SCAN_BYTES } from "../budgets.ts";
import type { HashlineEditConfig, ToolEnvironment } from "../config.ts";
import {
  checkRegexArguments,
  createArgumentBoundary,
  noArgumentProduct,
  type ReportArgumentIssue,
} from "../argument-validation.ts";

/** A list field: arrays only, because strict sampling cannot take a string-or-array union. */
const nonEmptyStrings = (description: string) =>
  Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description });

/** Grep parameters; descriptions state the configured defaults. */
function createGrepSchema({ defaultLimit, defaultContext }: HashlineEditConfig["grep"]) {
  return Type.Object(
    {
      pattern: nonEmptyStrings(
        "Match any pattern. In literal mode | is text. List alternatives separately.",
      ),
      path: Type.Optional(
        nonEmptyStrings("Existing paths, no wildcards. Defaults to the working directory."),
      ),
      glob: Type.Optional(
        nonEmptyStrings(
          "Ordered filename globs. Prefix exclusions with !, e.g. ['*.ts', '!**/*.test.ts'].",
        ),
      ),
      literal: Type.Boolean({
        description:
          "Use true for literal names, paths or code. Use false only for JavaScript regex (foo(0) matches foo0).",
      }),
      anchors: Type.Boolean({
        description:
          "true for edit anchors, false for numbered rows. Cut or invalid UTF-8 rows are always plain previews.",
      }),
      ignoreCase: Type.Optional(
        Type.Boolean({
          description:
            "true ignores case, false respects it. Default is true if all patterns can be analyzed and no pattern contains an uppercase letter.",
        }),
      ),
      context: Type.Optional(
        Type.Number({
          ...GREP_CONTEXT_RANGE,
          description: `Extra lines per side (${GREP_CONTEXT_RANGE.minimum}-${GREP_CONTEXT_RANGE.maximum}, default ${defaultContext}). Use 3-5 for edits. Mark context with ${CONTEXT_SEPARATOR} instead of ${ROW_SEPARATOR} and gaps with a ${CONTEXT_GAP} row.`,
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          ...POSITIVE_SAFE_INTEGER,
          description: `Max matching lines overall (default ${defaultLimit}).`,
        }),
      ),
    },
    { additionalProperties: false },
  );
}
type GrepSchema = ReturnType<typeof createGrepSchema>;
type GrepDetails = Partial<ReportDetails> & { textHash?: string };
type GrepTool = ToolDefinition<GrepSchema, GrepDetails | undefined>;
/** A list field as the call header sees it: streamed before Pi wraps a lone string. */
function streamedList(value: string | readonly string[] | null | undefined): readonly string[] {
  return value == null ? [] : typeof value === "string" ? [value] : value;
}

/** Validate JavaScript syntax once; the search never rejects a pattern V8 accepts. */
function checkGrepArguments(args: unknown, report: ReportArgumentIssue) {
  const { pattern, literal } = (args ?? {}) as Record<string, unknown>;
  const fields = Array.isArray(pattern)
    ? Array.from(pattern, (value, index) => [`pattern[${index}]`, value] as const)
    : [];
  checkRegexArguments("flags", GREP_FLAGS, literal !== false, fields, report);
  return noArgumentProduct;
}

/** Build the grep override (a ToolDefinition fragment for registerTool). */
/**
 * The card title's patterns: quoted when literal, between slashes when a regex, and bare while
 * `literal` is still streaming, so the title does not switch delimiters mid-stream.
 */
function patternTitle(patterns: readonly string[], literal: unknown): string {
  // JSON leaves C1 controls and bidi marks raw, so the quoted form is escaped too.
  if (literal === true)
    return patterns.map((pattern) => escapeControls(JSON.stringify(pattern))).join(", ");
  const escaped = patterns.map(escapeControls);
  return literal === false
    ? escaped.map((pattern) => `/${pattern}/`).join(", ")
    : escaped.join(", ");
}

export function makeGrepOverride({ cwd, config, budgets }: ToolEnvironment) {
  const { hashLen } = config;
  const grepSchema = createGrepSchema(config.grep);
  const boundary = createArgumentBoundary(grepSchema, cwd, budgets, checkGrepArguments);
  const defaultPaths = [{ absolutePath: resolve(cwd), spelling: "." }];

  return {
    name: "grep" as const,
    label: "grep",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Search file contents by line instead of shell rg or grep. Only complete valid UTF-8 rows can carry LINE#HASH anchors. Skips files with NUL. Directory searches honor ignores unless a positive glob matches, and skip .git and linked subdirectories. Name an ignored file or skipped directory directly in path to search it.",
    promptSnippet: "Search file contents",
    promptGuidelines: [
      "When you need several independent searches, send them as separate grep calls in one response; they run in parallel.",
    ],
    parameters: grepSchema,
    outputSchema: SCRIPT_OUTPUT_SCHEMAS.grep,
    prepareArguments: boundary.prepareArguments,
    constrainedSampling: STRICT_SAMPLING,

    renderShell: "default" as const,

    renderCall(args, theme) {
      const paths = streamedList(args?.path);
      const globs = streamedList(args?.glob);
      let text =
        theme.fg("toolTitle", theme.bold("grep ")) +
        theme.fg("accent", patternTitle(streamedList(args?.pattern), args?.literal)) +
        theme.fg("toolOutput", ` in ${paths.length ? paths.map(shortenHomePath).join(" ") : "."}`);
      if (globs.length) text += theme.fg("toolOutput", ` (${globs.join(", ")})`);
      // Strict sampling streams unused optional fields as null.
      if (args?.limit != null) text += theme.fg("toolOutput", ` limit ${args.limit}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { isPartial, expanded }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Searching…"), 0, 0);
      if (context.isError) return renderToolError(result, "grep", theme, expanded, context);
      const { content, report } = splitReport(result, "grep");
      if (content.length > 1)
        return renderUnverifiedOutput(content, report, expanded, theme, context);
      const payload = content[0];
      const text = payload?.type === "text" ? payload.text : undefined;
      const stored = result.details?.textHash;
      // Group rows only in the text this tool produced; a hook's rewrite shows as plain rows.
      const lines =
        text === undefined
          ? []
          : stored !== undefined && stored !== displayHash(text)
            ? text.split("\n").map((line) => renderPlainOutputLine(line, theme))
            : toDisplayLines(text, theme);
      return renderOutputPreview(
        lines,
        expanded,
        theme,
        context,
        report ? reportLines(report, theme, undefined, { expanded, cwd: context.cwd }) : [],
      );
    },

    async execute(_toolCallId, input, piSignal) {
      const { args: params, paths: requestedPaths } = boundary.afterHooks(input);
      const signal = callSignal(piSignal);
      const budget = budgets();
      return runTool("grep", { path: params.path, signal, budget }, async () => {
        throwIfCancelled(signal);
        const patterns = params.pattern;
        const effectiveLimit = params.limit ?? config.grep.defaultLimit;
        const { literal } = params;
        const query = {
          patterns,
          literal,
          ignoreCase: params.ignoreCase ?? smartIgnoreCase(patterns, literal),
        };
        const globs = params.glob ?? [];
        const { paths, missing } = await resolveSearchPaths(
          params.path === undefined ? defaultPaths : requestedPaths,
        );
        const admitted = await filterExplicitFilesByGlob(cwd, globs, paths, signal);
        const { warnings: searchWarnings, ...search } = await searchFiles({
          scope: { cwd, globs, searchPaths: admitted.searchPaths },
          query,
          limit: effectiveLimit,
          timeoutMs: config.grep.regexTimeoutMs,
          signal,
        });
        const { payload, files, facts, payloadShowsCounts, next } = await grepOutput({
          cwd,
          search,
          context: params.context ?? config.grep.defaultContext,
          anchors: params.anchors ? createAnchorFormatter(hashLen) : undefined,
          signal,
          // Each stage returns its warnings in order; the report states them in stage order.
          warnings: [...admitted.warnings, ...searchWarnings],
          missing,
          effectiveLimit,
          literalPipe: literal && patterns.some((pattern) => pattern.includes("|")),
          budget,
        });
        const result = reportResult(
          { tool: "grep", path: params.path, ...facts, payloadShowsCounts },
          payload === undefined ? [] : [{ type: "text" as const, text: payload }],
          budget,
          {
            details: payload === undefined ? {} : { textHash: displayHash(payload) },
            variant: next,
            displayedCR: files.some((file) => file.lines.some(([, raw]) => raw.includes("\r"))),
          },
        );
        const { report } = result.details;
        const structuredContent: GrepScriptOutput = { files };
        if (report.outputLimit !== undefined) {
          structuredContent.truncated = true;
          structuredContent.matchedLines = facts.matches;
          structuredContent.matchedFiles = facts.files;
        }
        if (report.matchLimit !== undefined) structuredContent.matchLimit = report.matchLimit;
        if (report.scanLimit !== undefined) structuredContent.scanLimit = MAX_UNNARROWED_SCAN_BYTES;
        if (report.missing) structuredContent.missing = report.missing;
        if (report.omittedMissing) structuredContent.omittedMissing = report.omittedMissing;
        if (report.invalidUtf8) structuredContent.invalidUtf8 = report.invalidUtf8;
        if (report.diagnostics !== undefined) structuredContent.diagnostics = report.diagnostics;
        if (report.literalPipe) structuredContent.literalPipe = true;
        return { ...result, structuredContent };
      });
    },
  } satisfies GrepTool;
}
