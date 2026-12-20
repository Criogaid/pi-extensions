/**
 * Override read: recognized images and NUL-containing files delegate to Pi's
 * built-in read; other valid UTF-8 text is a header and anchored rows, or with
 * `anchors: false` the lines alone.
 *
 * Hashes are computed from the current content on the fly — nothing is stored.
 * The hash is `(line number, content)`, recomputed and checked at edit time, so
 * no snapshot is needed to verify an anchor later.
 *
 * @module pi-hashline-edit/pi
 */

import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import {
  createReadToolDefinition,
  detectSupportedImageMimeTypeFromFile,
  type ReadToolDetails,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { IsString, IsUnion, Type, type TSchema } from "typebox";
import { readWindow } from "../read-window.ts";
import {
  createAnchorFormatter,
  CR_HINT,
  type HashlineRow,
  parseHashline,
  ROW_SEPARATOR,
} from "../anchor-format.ts";
import { serializePath } from "../path.ts";
import { escapeControls } from "../../generated/terminal-text.ts";
import {
  displayHash,
  renderCardBody,
  renderCodeRows,
  renderPlainOutputLine,
  renderToolError,
  reportLines,
  splitReport,
} from "../render/cards.ts";
import { POSITIVE_SAFE_INTEGER, STRICT_SAMPLING } from "../schema.ts";
import { HashlineError } from "../../core/errors.ts";
import { requireRegularFile } from "../file-read.ts";
import { callSignal, throwIfCancelled } from "../error-text.ts";
import { reportResult, runTool, type ReportDetails } from "../report.ts";
import { SCRIPT_OUTPUT_SCHEMAS } from "../report-schema.ts";
import type { ToolEnvironment } from "../config.ts";
import { createArgumentBoundary, noArgumentProduct } from "../argument-validation.ts";

const DEFAULT_OFFSET = 1;

/**
 * Pi's read details for a delegated native read; the report states this read's own facts.
 * Plain reads carry the terminal header separately. Only exceptional windows
 * add a model status line. A hook changing that text invalidates row numbering.
 */
interface ReadFrame {
  readonly status: string;
  readonly count: number;
  readonly textHash: string;
}
type ReadDetails = (ReadToolDetails & { nativeRead?: true; header?: string; frame?: ReadFrame }) &
  Partial<ReportDetails>;

// Pi's public factory erases the output type. Its toReadOutput emits only these variants.
type NativeReadOutput = string | (Pick<ImageContent, keyof ImageContent> & { note: string });

/** This read's output schema: its own text result, and each result of Pi's read other than plain text. */
function readOutputSchema(native: TSchema | undefined): TSchema {
  const nativeVariants = native !== undefined && IsUnion(native) ? native.anyOf : [];
  return Type.Union([
    ...SCRIPT_OUTPUT_SCHEMAS.read.anyOf,
    ...nativeVariants.filter((variant) => !IsString(variant)),
  ]);
}

/**
 * Header line: `<path> · <N> line(s)`, optionally ` (from line <offset>)` and
 * ` · no trailing newline`. A missing final newline is a byte-level fact the
 * numbered rows cannot show, so the header, which the model never copies into an
 * edit `lines`, states it. An anchored read's text starts with this line; a read with
 * `anchors: false` carries it in `details`. READ_HEADER is the TUI's parser for this
 * exact line.
 */
function formatReadHeader(
  path: string,
  totalLines: number,
  start: number,
  finalNewline: boolean,
): string {
  const shownFrom = start > DEFAULT_OFFSET ? ` (from line ${start})` : "";
  const count = `${totalLines} line${totalLines === 1 ? "" : "s"}`;
  return `${path} · ${count}${shownFrom}${finalNewline ? "" : " · no trailing newline"}`;
}
const READ_HEADER = /^(.+?) · ((\d+) lines?(?: \(from line (\d+)\))?(?: · no trailing newline)?)$/s;

function plainWindow(
  body: string,
  start: number,
  count: number,
  total: number,
  displayedCR: boolean,
  nextOffset?: number,
  limitText?: string,
): { text: string; frame?: ReadFrame } {
  const trimmed = body.trim();
  if (
    !displayedCR &&
    start === 1 &&
    count === total &&
    trimmed &&
    trimmed !== "(no tool output)" &&
    !/^(?:\[read |\{\s*"error"\s*:)/.test(trimmed)
  )
    return { text: body };

  const facts = [count ? `${start}-${start + count - 1}/${total}` : "0 lines"];
  if (!count && limitText) facts.push(`lineTooLong=${limitText} at line ${start}`);
  if (count && !trimmed) facts.push("whitespace only");
  if (nextOffset !== undefined) facts.push(`nextOffset=${nextOffset}`);
  if (count && limitText) facts.push(`outputLimit=${limitText}`);
  if (displayedCR) facts.push(CR_HINT);
  const status = `[read ${facts.join(" ")}]`;
  const text = count ? status + "\n" + body : status;
  return { text, frame: { status, count, textHash: displayHash(text) } };
}

function unframe(text: string, frame: ReadFrame): string | undefined {
  if (
    typeof frame?.status !== "string" ||
    !frame.status.startsWith("[read ") ||
    frame.status.includes("\n") ||
    !Number.isSafeInteger(frame.count) ||
    frame.count < 0 ||
    frame.textHash !== displayHash(text)
  )
    return undefined;
  if (frame.count === 0) return text === frame.status ? "" : undefined;
  const prefix = frame.status + "\n";
  if (!text.startsWith(prefix)) return undefined;
  return text.slice(prefix.length);
}

/**
 * Render the expanded read body for the TUI: color the header and render the rows
 * through `renderCodeRows`, with the `LINE#HASH§` prefix stripped from every anchor
 * line (rows read with `anchors: false` have no prefix and are numbered from the
 * header's offset). An unrecognized anchor row displays the entire body as literal text.
 * Notices are rendered from report facts.
 */
function renderReadBody(
  text: string,
  path: string,
  plainHeader: string | undefined,
  lineTooLong: string | undefined,
  theme: Theme,
): string {
  const plain = plainHeader !== undefined;
  // Interpolation also coerces text supplied by result hooks for unanchored reads.
  const lines = (plain ? `${plainHeader}\n${text}` : text).split("\n");
  const header = READ_HEADER.exec(lines[0]);
  // An anchored result with no rows still has an LF after its header.
  if (!plain && lines.at(-1) === "") lines.pop();
  const out = header
    ? [theme.fg("success", escapeControls(header[1])) + theme.fg("dim", ` · ${header[2]}`)]
    : [];

  const firstLine = Number(header?.[4] ?? DEFAULT_OFFSET);
  // Unanchored text cannot distinguish zero rows from one empty row. Use the read's metadata.
  let bodyStart = Number(header !== null);
  if (plain && (lineTooLong !== undefined || firstLine > Number(header?.[3] ?? 0)))
    bodyStart = lines.length;

  const parseRow = plain
    ? (content: string, index: number) => ({
        lineNo: String(firstLine + index - bodyStart),
        content,
        context: false,
      })
    : parseHashline;
  const rows: HashlineRow[] = [];
  for (let i = bodyStart; i < lines.length; i++) {
    const row = parseRow(lines[i], i);
    if (!row)
      return out
        .concat(lines.slice(bodyStart).map((line) => renderPlainOutputLine(line, theme)))
        .join("\n");
    rows.push(row);
  }
  // Line numbers ascend, so the last one is the widest.
  const lineNoWidth = rows.at(-1)?.lineNo.length ?? 0;
  return out.concat(renderCodeRows(path, rows, lineNoWidth, theme)).join("\n");
}

const BYTES_PER_KIB = 1024;

/** Build the read override (a ToolDefinition fragment for registerTool). */
export function makeReadOverride(
  { cwd, config, budgets }: ToolEnvironment,
  autoResizeImages: boolean,
) {
  const { hashLen } = config;
  const { defaultLimit, maxKiB } = config.read;
  // An explicit read.maxKiB caps read output; otherwise the selected model's budget does.
  const configuredBytes = maxKiB === undefined ? undefined : maxKiB * BYTES_PER_KIB;
  const builtin = createReadToolDefinition(cwd);
  // A TypeBox object, not a spread of Pi's plain JSON schema: argument diagnostics pick
  // single fields from it, which needs TypeBox's own schema kinds.
  const parameters = Type.Object(
    {
      path: Type.String({ ...builtin.parameters.properties.path, minLength: 1 }),
      offset: Type.Optional(
        Type.Number({
          ...POSITIVE_SAFE_INTEGER,
          description: `First line (1-based, default ${DEFAULT_OFFSET}). Use with limit for large files.`,
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          ...POSITIVE_SAFE_INTEGER,
          description: `Maximum lines to read (default ${defaultLimit}).`,
        }),
      ),
      anchors: Type.Boolean({
        description: "true for editable anchors, false for plain text.",
      }),
    },
    { additionalProperties: false },
  );

  const boundary = createArgumentBoundary(parameters, cwd, budgets, () => noArgumentProduct);
  return {
    name: "read" as const,
    label: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description: `Read text or images. Anchored rows use LINE#HASH${ROW_SEPARATOR}content. Plain reads mark partial, blank or ambiguous results. Display maps CRLF to LF and lone CR to ␍.`,
    promptSnippet: "Read file text, with line anchors for edit",
    promptGuidelines: ["Files containing NUL go to native read without a Hashline header."],
    parameters,
    // Scripts receive the report's object for text, and Pi's image block for a delegated image.
    outputSchema: readOutputSchema(builtin.outputSchema),
    prepareArguments: boundary.prepareArguments,
    constrainedSampling: STRICT_SAMPLING,
    renderShell: "default" as const,

    renderCall: builtin.renderCall,

    renderResult(
      result,
      options,
      theme,
      context: Parameters<NonNullable<typeof builtin.renderResult>>[3],
    ) {
      const { isPartial, expanded } = options;
      if (isPartial) return new Text(theme.fg("warning", "Reading…"), 0, 0);
      if (context.isError) return renderToolError(result, "read", theme, expanded, context);
      const { content, report } = splitReport(result, "read");
      if (result.details?.nativeRead)
        // biome-ignore lint/style/noNonNullAssertion: Pi's built-in read tool always defines renderResult.
        return builtin.renderResult!({ ...result, content }, options, theme, context);
      // Collapsed (not expanded): show nothing — the call line carries the
      // title, matching the built-in read's fold behavior.
      if (!expanded) return new Text("", 0, 0);
      const raw = content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const frame = result.details?.frame;
      const text = frame === undefined ? raw : unframe(raw, frame);
      const plainHeader = result.details?.header;
      if (
        text === undefined ||
        content.length > 1 ||
        (frame !== undefined && !plainHeader) ||
        (plainHeader !== undefined &&
          (typeof plainHeader !== "string" || !READ_HEADER.test(plainHeader)))
      ) {
        return renderCardBody(
          raw.split("\n").map((line) => renderPlainOutputLine(line, theme)),
          theme,
          context,
        );
      }
      const body = renderReadBody(
        text,
        String(context.args?.path ?? ""),
        plainHeader,
        report?.lineTooLong,
        theme,
      );
      return renderCardBody(
        [body],
        theme,
        context,
        report ? reportLines(report, theme, undefined, { expanded, cwd: context.cwd }) : [],
      );
    },

    async execute(
      toolCallId,
      input,
      piSignal,
      onUpdate,
      ctx,
    ): Promise<AgentToolResult<ReadDetails | undefined>> {
      const {
        args,
        paths: [{ absolutePath: absPath }],
      } = boundary.afterHooks(input);
      const { anchors: anchored, ...params } = args;
      const signal = callSignal(piSignal);
      const budget = budgets();
      const maxBytes = configuredBytes ?? budget.readBytes;
      return runTool("read", { path: params.path, signal, budget }, async () => {
        throwIfCancelled(signal);
        const start = params.offset ?? DEFAULT_OFFSET;
        const limit = params.limit ?? defaultLimit;
        const plain = !anchored;
        const report = { tool: "read" as const, path: params.path };
        const readNative = async () => {
          // Bind I/O to our target: native resolution may normalize or try filename variants.
          const native = createReadToolDefinition(cwd, {
            autoResizeImages,
            operations: {
              access: () => access(absPath, constants.R_OK),
              readFile: () => readFile(absPath),
              // Recheck the delegated read's target, which can change after the dispatch probe.
              detectImageMimeType: () => detectSupportedImageMimeTypeFromFile(absPath),
            },
          });
          const result = await native.execute(
            toolCallId,
            { ...params, path: absPath },
            piSignal,
            onUpdate,
            ctx,
          );
          const delegated = reportResult(report, result.content, budget, {
            details: { ...result.details, nativeRead: true as const },
          });
          // Pi's native read returns a string or a structured image.
          const output = result.structuredContent as NativeReadOutput;
          return {
            ...delegated,
            structuredContent:
              typeof output === "string" ? { text: output, nativeRead: true } : output,
          };
        };

        // Opening a FIFO or device can block before any cancellation check runs.
        requireRegularFile(await stat(absPath));
        if (await detectSupportedImageMimeTypeFromFile(absPath)) return readNative();

        const stats = await readWindow(
          absPath,
          start,
          limit,
          maxBytes,
          anchored ? createAnchorFormatter(hashLen) : undefined,
          signal,
        );
        if (stats.hasNul) return readNative();
        // Rows without a header show no rows and one empty row as the same text, so a window that
        // starts past the last line is a failure. An empty file read from its first line is empty text.
        if (plain && start > Math.max(stats.totalLines, DEFAULT_OFFSET)) {
          throw new HashlineError("OFFSET_PAST_END", "Offset is past the last line.", {
            facts: { totalLines: stats.totalLines },
            ...(stats.totalLines === 0 ? { next: "emptyFile" as const } : {}),
          });
        }
        const { rows, nextOffset, limitText, page } = stats;
        const limitFact =
          rows.length === 0 ? { lineTooLong: limitText } : { outputLimit: limitText };
        const header = formatReadHeader(
          serializePath(cwd, absPath),
          stats.totalLines,
          start,
          stats.finalNewline,
        );
        const body = rows.join("\n");
        const display = plain
          ? plainWindow(
              body,
              start,
              rows.length,
              stats.totalLines,
              stats.displayedCR,
              nextOffset,
              limitText,
            )
          : { text: header + "\n" + body };
        const result = reportResult(
          {
            ...report,
            nextOffset,
            callShowsNextOffset:
              anchored && !limitText && params.limit !== undefined ? true : undefined,
            ...limitFact,
          },
          [{ type: "text", text: display.text }],
          budget,
          {
            details: plain ? { header, ...(display.frame && { frame: display.frame }) } : undefined,
            inlineStatus: plain,
            displayedCR: stats.displayedCR,
          },
        );
        return { ...result, structuredContent: page };
      });
    },
  } satisfies ToolDefinition<typeof parameters, ReadDetails | undefined>;
}
