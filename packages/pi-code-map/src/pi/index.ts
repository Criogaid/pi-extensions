import { statSync } from "node:fs";
import { resolve } from "node:path";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TObject, Type } from "typebox";
import { throwIfAborted } from "../core/abort.ts";
import { formatDirectoryOutline, outlineDirectory } from "../core/directory.ts";
import { type Failure, failureOf, formatFailure } from "../core/errors.ts";
import { DEFAULT_HASH_LEN, isHashLen } from "../core/hash.ts";
import { resolveToolPath } from "../core/lines.ts";
import { LOCAL_BUNDLE } from "../core/local-dependencies.ts";
import { locateSymbolsWithLayout } from "../core/locate.ts";
import { formatOutline, outlineFile } from "../core/outline.ts";
import { FILE_BLOCK_SEPARATOR, joinFileBlocks, type OutputBlock } from "../core/output-layout.ts";
import { pagePlan, planSlices, renderPlan } from "../core/slice.ts";
import { clampText, splitBudget, utf8Bytes } from "../core/text.ts";
import { readPluginConfig } from "../generated/config.ts";
import { codeMapBudgets } from "./budgets.ts";
import { cardDetails, codeMapRenderers } from "./render.ts";
import {
  directoryOutput,
  failedItem,
  fileOutlineOutput,
  LINE_RANGE_SCHEMA,
  locateOutput,
  outlineOutput,
  SCRIPT_OUTPUT_SCHEMAS,
  sliceFileOutput,
  sliceOutput,
  textContent,
} from "./script-output.ts";

/** Request provider strict JSON Schema sampling when supported; fall back gracefully otherwise. */
const STRICT_SAMPLING = {
  type: "json_schema",
  strict: "prefer",
} as const;

const BUNDLE_SCHEMA = Type.Optional(Type.Literal(LOCAL_BUNDLE));

const FILE_SLICE_SCHEMA = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    symbols: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 32 })),
    ranges: Type.Optional(Type.Array(LINE_RANGE_SCHEMA, { maxItems: 32 })),
    bundle: BUNDLE_SCHEMA,
    anchors: Type.Optional(Type.Boolean()),
    contextLines: Type.Optional(Type.Number({ minimum: 0, multipleOf: 1, maximum: 20 })),
  },
  { additionalProperties: false },
);

type FileSliceRequest = Static<typeof FILE_SLICE_SCHEMA>;

/** The whole request failed and has no items to report. */
function requestFailure(failure: Failure) {
  const text = formatFailure(failure);
  return {
    isError: true,
    content: textContent(text),
    structuredContent: { ...failure },
    details: { error: text },
  };
}

/** The error of a batch without any success. One item keeps its own code. */
function batchFailure(failures: readonly Failure[]): Failure {
  return failures.length === 1
    ? failures[0]
    : {
        error: "BATCH_FAILED",
        message: `All ${failures.length} items failed. Each item has its own error.`,
      };
}

/** Budget in bytes per block of a batch joined by blank lines. */
function allocateBlockBudgets(sizes: readonly number[], totalBytes: number): number[] {
  const separatorBytes = (sizes.length - 1) * FILE_BLOCK_SEPARATOR.length;
  return splitBudget(sizes, totalBytes - separatorBytes);
}

/** Text of a failed batch: the failure of the whole batch first, then that of each item. */
function failedBatchText(failure: Failure, itemTexts: readonly string[], maxBytes: number): string {
  const heading = itemTexts.length > 1 ? `${formatFailure(failure)}\n` : "";
  const budgets = allocateBlockBudgets(itemTexts.map(utf8Bytes), maxBytes - utf8Bytes(heading));
  return (
    heading + itemTexts.map((text, i) => clampText(text, budgets[i])).join(FILE_BLOCK_SEPARATOR)
  );
}

function readRequestOf(
  params: FileSliceRequest,
  defaults: Pick<FileSliceRequest, "anchors" | "contextLines">,
) {
  const { path, symbols, ranges, bundle } = params;
  return {
    displayPath: path,
    symbols,
    ranges,
    bundle,
    anchors: params.anchors ?? defaults.anchors ?? false,
    contextLines: params.contextLines ?? defaults.contextLines ?? 0,
  };
}

function registerCodeMapTool<TParams extends TObject, Details>(
  pi: ExtensionAPI,
  tool: ToolDefinition<TParams, Details>,
): void {
  pi.registerTool({
    ...tool,
    async execute(id, input, signal, onUpdate, context) {
      throwIfAborted(signal);
      // A tool_call hook can change JSON arguments after Pi validates them. Apply the same checks at execution time.
      const validated: unknown = validateToolArguments(tool, {
        type: "toolCall",
        id,
        name: tool.name,
        arguments: input as ToolCall["arguments"],
      });
      // The validator erases the type parameter. The schema we just checked determines the argument type for execute.
      return tool.execute(
        id,
        validated as Parameters<typeof tool.execute>[1],
        signal,
        onUpdate,
        context,
      );
    },
  });
}

function readHashLen(baseDir: string): number | undefined {
  return readPluginConfig({
    baseDir,
    plugin: "pi-hashline-edit",
    legacyFile: resolve(baseDir, "settings.json"),
    legacyKey: "hashlineEdit",
    canMigrate: () => false,
    parse(value) {
      const len =
        value !== null && typeof value === "object" && "hashLen" in value
          ? value.hashLen
          : undefined;
      return isHashLen(len) ? len : DEFAULT_HASH_LEN;
    },
  });
}

export function resolveEffectiveHashLen(trustedCwd: string | undefined): number {
  const project = trustedCwd === undefined ? undefined : readHashLen(resolve(trustedCwd, ".pi"));
  return project ?? readHashLen(getAgentDir()) ?? DEFAULT_HASH_LEN;
}

export function registerCodeMap(pi: ExtensionAPI): void {
  // Match Hashline's session snapshot, including when a headless session skips session_start.
  const hashLenByCwd = new Map<string | undefined, number>();
  const getSessionHashLen = (ctx: ExtensionContext): number => {
    const key = ctx.isProjectTrusted?.() ? resolve(ctx.cwd) : undefined;
    const cached = hashLenByCwd.get(key);
    if (cached !== undefined) return cached;
    const hashLen = resolveEffectiveHashLen(key);
    hashLenByCwd.set(key, hashLen);
    return hashLen;
  };

  pi.on("session_start", (_event, ctx) => {
    hashLenByCwd.clear();
    getSessionHashLen(ctx);
  });

  registerCodeMapTool(pi, {
    name: "locate",
    label: "Locate Symbols",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    promptSnippet:
      "Find symbol defs, references grouped by enclosing symbol, and optionally inline def bodies",
    promptGuidelines: [
      "Use locate(queries, readDefs:true) to get definitions, grouped references, and bodies in one call (batch inside codemode with other reads/commands when inspecting multiple targets).",
    ],
    description:
      "Locate symbols across the repo: returns ranked definitions with line spans and references grouped by enclosing symbol. Set readDefs:true to inline definition bodies (and anchors:true if editing).",
    parameters: Type.Object(
      {
        queries: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 10 }),
        path: Type.Optional(Type.String({ minLength: 1 })),
        glob: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 10 })),
        include: Type.Optional(
          Type.Union([Type.Literal("defs"), Type.Literal("refs"), Type.Literal("both")]),
        ),
        readDefs: Type.Optional(Type.Boolean()),
        anchors: Type.Optional(Type.Boolean()),
        maxRefsPerQuery: Type.Optional(Type.Number({ minimum: 1, multipleOf: 1, maximum: 60 })),
      },
      { additionalProperties: false },
    ),
    outputSchema: SCRIPT_OUTPUT_SCHEMAS.locate,
    constrainedSampling: STRICT_SAMPLING,
    ...codeMapRenderers("locate"),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { cwd } = ctx;
      const { locateBytes } = codeMapBudgets(ctx.model?.contextWindow);
      try {
        const hashLen = getSessionHashLen(ctx);
        const res = await locateSymbolsWithLayout({
          maxBytes: locateBytes,
          cwd,
          queries: params.queries,
          path: params.path,
          glob: params.glob,
          include: params.include,
          readDefs: params.readDefs,
          anchors: params.anchors,
          hashLen,
          maxRefsPerQuery: params.maxRefsPerQuery,
          signal,
        });
        throwIfAborted(signal);
        const { text, files, report, ...facts } = res;
        return {
          content: textContent(text),
          structuredContent: locateOutput(
            report,
            { anchors: params.anchors ?? false, hashLen },
            locateBytes,
          ),
          details: { ...facts, ...cardDetails(text, files) },
        };
      } catch (err) {
        throwIfAborted(signal);
        return requestFailure(failureOf(err));
      }
    },
  });

  registerCodeMapTool(pi, {
    name: "outline",
    label: "Code Outline",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    promptSnippet: "Outline files or summarize the source files in a directory",
    promptGuidelines: [
      "Use outline on unfamiliar directories or on large files (>150 lines) before slicing.",
    ],
    description:
      "List symbols/headings with line spans for files or one row per direct source file for directories. Pass filter to narrow results.",
    parameters: Type.Object(
      {
        paths: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 20 }),
        filter: Type.Optional(Type.String({ minLength: 1 })),
        maxDepth: Type.Optional(Type.Number({ minimum: 0, multipleOf: 1, maximum: 4 })),
      },
      { additionalProperties: false },
    ),
    outputSchema: SCRIPT_OUTPUT_SCHEMAS.outline,
    constrainedSampling: STRICT_SAMPLING,
    ...codeMapRenderers("outline"),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { cwd } = ctx;
      const { outlineBytes } = codeMapBudgets(ctx.model?.contextWindow);
      const parsed = await Promise.all(
        params.paths.map(async (rawPath) => {
          throwIfAborted(signal);
          try {
            const abs = resolveToolPath(cwd, rawPath);
            if (statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
              const { maxDepth, filter } = params;
              const res = await outlineDirectory(abs, rawPath, { cwd, maxDepth, filter, signal });
              const render = (maxBytes?: number) => formatDirectoryOutline(res, maxBytes);
              const output = directoryOutput(res, outlineBytes);
              return { path: rawPath, output, render, fullText: render() };
            }
            const res = await outlineFile(abs, {
              displayPath: rawPath,
              maxDepth: params.maxDepth,
              filter: params.filter,
            });
            const render = (maxBytes?: number) => formatOutline(res, { maxBytes });
            const output = fileOutlineOutput(res, outlineBytes);
            return { path: rawPath, output, render, fullText: render() };
          } catch (err) {
            throwIfAborted(signal);
            const failure = failureOf(err);
            return {
              failure,
              output: failedItem(rawPath, failure),
              fullText: `${rawPath}: ${formatFailure(failure)}`,
            };
          }
        }),
      );
      throwIfAborted(signal);

      const results = parsed.map((p) => p.output);
      const failures = parsed.flatMap((p) => (p.failure ? [p.failure] : []));
      const facts = { files: parsed.length, succeeded: parsed.length - failures.length };
      if (facts.succeeded === 0) {
        const failure = batchFailure(failures);
        return {
          isError: true,
          content: textContent(
            failedBatchText(
              failure,
              parsed.map((p) => p.fullText),
              outlineBytes,
            ),
          ),
          structuredContent: outlineOutput(results, failure),
          details: { ...facts, error: formatFailure(failure) },
        };
      }

      const budgets = allocateBlockBudgets(
        parsed.map((p) => utf8Bytes(p.fullText)),
        outlineBytes,
      );
      const joined = joinFileBlocks(
        parsed.map((p, i): OutputBlock => {
          if (p.failure) return { text: clampText(p.fullText, budgets[i]) };
          const text = utf8Bytes(p.fullText) > budgets[i] ? p.render(budgets[i]) : p.fullText;
          return { text, file: { path: p.path } };
        }),
      );
      return {
        isError: false,
        content: textContent(joined.text),
        structuredContent: outlineOutput(results),
        details: { ...facts, ...cardDetails(joined.text, joined.files) },
      };
    },
  });

  registerCodeMapTool(pi, {
    name: "read_slice",
    label: "Read Slice",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    promptSnippet:
      "Read symbols/ranges from one or more files (anchors:true for files you will edit)",
    promptGuidelines: [
      "Use read_slice (directly or inside codemode batches) to read targeted symbols, line ranges, or multi-file slices; set anchors:true upfront on files you plan to edit to avoid re-reading, and keep anchors:false on read-only/reference files.",
    ],
    description:
      'Read symbols and/or [start,end] ranges from one file (path) or up to 12 files (files[]; omit symbols/ranges to read a whole file within budget). For JS/TS symbols, bundle:"local" includes directly referenced same-file declarations. Set anchors:true for LINE#HASH§ edit anchors.',
    parameters: Type.Object(
      {
        path: Type.Optional(Type.String({ minLength: 1 })),
        symbols: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 32 })),
        ranges: Type.Optional(Type.Array(LINE_RANGE_SCHEMA, { maxItems: 32 })),
        bundle: BUNDLE_SCHEMA,
        files: Type.Optional(Type.Array(FILE_SLICE_SCHEMA, { minItems: 1, maxItems: 12 })),
        anchors: Type.Optional(Type.Boolean()),
        contextLines: Type.Optional(Type.Number({ minimum: 0, multipleOf: 1, maximum: 20 })),
      },
      { additionalProperties: false },
    ),
    outputSchema: SCRIPT_OUTPUT_SCHEMAS.read_slice,
    constrainedSampling: STRICT_SAMPLING,
    ...codeMapRenderers("read_slice"),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { cwd } = ctx;
      const hashLen = getSessionHashLen(ctx);
      const { sliceBytes } = codeMapBudgets(ctx.model?.contextWindow);

      // Each file's targets and dependency options belong in its files[] entry.
      if (params.files) {
        if (
          params.path !== undefined ||
          params.symbols !== undefined ||
          params.ranges !== undefined ||
          params.bundle !== undefined
        ) {
          return requestFailure({
            error: "INVALID_ARGUMENTS",
            message:
              "read_slice cannot mix `files[]` with top-level `path`, `symbols`, `ranges`, or `bundle`; put each file's targets inside `files[]`.",
          });
        }
        const preliminary = await Promise.all(
          params.files.map(async (item) => {
            throwIfAborted(signal);
            try {
              const wholeFile = !item.symbols?.length && !item.ranges?.length;
              const plan = await planSlices(resolveToolPath(cwd, item.path), {
                ...readRequestOf(item, params),
                wholeFile,
                hashLen,
              });
              return {
                plan,
                output: sliceFileOutput(plan, pagePlan(plan, sliceBytes)),
                full: renderPlan(plan, sliceBytes, sliceBytes),
              };
            } catch (err) {
              throwIfAborted(signal);
              const failure = failureOf(err);
              return {
                failure,
                output: failedItem(item.path, failure),
                errorText: `${item.path}: ${formatFailure(failure)}`,
              };
            }
          }),
        );
        throwIfAborted(signal);

        const files = preliminary.map((p) => p.output);
        const failures = preliminary.flatMap((p) => (p.failure ? [p.failure] : []));
        if (failures.length === preliminary.length) {
          const failure = batchFailure(failures);
          const errorTexts = preliminary.flatMap((p) => (p.failure ? [p.errorText] : []));
          return {
            isError: true,
            content: textContent(failedBatchText(failure, errorTexts, sliceBytes)),
            structuredContent: sliceOutput(files, failure),
            details: { files: files.length, succeeded: 0, error: formatFailure(failure) },
          };
        }

        const budgets = allocateBlockBudgets(
          preliminary.map((p) => utf8Bytes(p.failure ? p.errorText : p.full.text)),
          sliceBytes,
        );
        const blocks: OutputBlock[] = [];
        let totalSlices = 0;
        let anyTruncated = false;
        for (const [i, p] of preliminary.entries()) {
          if (p.failure) {
            const text = clampText(p.errorText, budgets[i]);
            blocks.push({ text });
            if (text !== p.errorText) anyTruncated = true;
            continue;
          }
          const res =
            utf8Bytes(p.full.text) > budgets[i]
              ? renderPlan(p.plan, budgets[i], sliceBytes)
              : p.full;
          blocks.push(res);
          totalSlices += res.resolvedRanges.length;
          if (res.truncated) anyTruncated = true;
        }
        const joined = joinFileBlocks(blocks);
        return {
          isError: false,
          content: textContent(joined.text),
          structuredContent: sliceOutput(files),
          details: {
            files: files.length,
            succeeded: files.length - failures.length,
            slices: totalSlices,
            truncated: anyTruncated,
            ...cardDetails(joined.text, joined.files),
          },
        };
      }

      // Single-file mode
      const { path } = params;
      if (!path) {
        return requestFailure({
          error: "INVALID_ARGUMENTS",
          message: "read_slice requires either `path` (with symbols/ranges) or `files[]`.",
        });
      }

      try {
        throwIfAborted(signal);
        const plan = await planSlices(resolveToolPath(cwd, path), {
          ...readRequestOf({ ...params, path }, {}),
          hashLen,
        });
        const res = renderPlan(plan, sliceBytes, sliceBytes);
        throwIfAborted(signal);
        return {
          content: textContent(res.text),
          structuredContent: sliceOutput([sliceFileOutput(plan, pagePlan(plan, sliceBytes))]),
          details: {
            slices: res.resolvedRanges.length,
            truncated: res.truncated,
            missingSymbols: res.missingSymbols,
            ...cardDetails(res.text, [{ ...res.file, offset: 0 }]),
          },
        };
      } catch (err) {
        throwIfAborted(signal);
        const failure = failureOf(err);
        return {
          ...requestFailure(failure),
          structuredContent: sliceOutput([failedItem(path, failure)], failure),
        };
      }
    },
  });
}
