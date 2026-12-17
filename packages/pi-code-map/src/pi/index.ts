import { statSync } from "node:fs";
import { resolve } from "node:path";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TObject, Type } from "typebox";
import { throwIfAborted } from "../core/abort.ts";
import { formatDirectoryOutline, outlineDirectory } from "../core/directory.ts";
import { DEFAULT_HASH_LEN, isHashLen } from "../core/hash.ts";
import { resolveToolPath } from "../core/lines.ts";
import { LOCAL_BUNDLE } from "../core/local-dependencies.ts";
import { locateSymbolsWithLayout } from "../core/locate.ts";
import { formatOutline, outlineFile } from "../core/outline.ts";
import { FILE_BLOCK_SEPARATOR, joinFileBlocks, type OutputBlock } from "../core/output-layout.ts";
import { readSliceWithLayout } from "../core/slice.ts";
import { clampText, splitBudget } from "../core/text.ts";
import { readPluginConfig } from "../generated/config.ts";
import { cardDetails, codeMapRenderers } from "./render.ts";
import {
  batchScriptResult,
  LINE_RANGE_SCHEMA,
  SCRIPT_OUTPUT_SCHEMAS,
  type ScriptOutput,
  scriptResult,
  sliceFileOutput,
  textContent,
} from "./script-output.ts";

const DEFAULT_OUTLINE_BUDGET_CHARS = 24_000;
const DEFAULT_SLICE_BUDGET_CHARS = 32_000;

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

function errorResult(message: string) {
  return {
    isError: true,
    content: textContent(message),
    details: { error: message },
  };
}

/** Budget per block of a batch joined by blank lines. */
function allocateBlockBudgets(lengths: readonly number[], totalChars: number): number[] {
  const separatorChars = (lengths.length - 1) * FILE_BLOCK_SEPARATOR.length;
  return splitBudget(lengths, totalChars - separatorChars);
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
      return tool.execute(id, validated as Parameters<typeof tool.execute>[1], signal, onUpdate, context);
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
      const len = value !== null && typeof value === "object" && "hashLen" in value ? value.hashLen : undefined;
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
    promptSnippet: "Find symbol defs, references grouped by enclosing symbol, and optionally inline def bodies",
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
        include: Type.Optional(Type.Union([Type.Literal("defs"), Type.Literal("refs"), Type.Literal("both")])),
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
      try {
        const hashLen = getSessionHashLen(ctx);
        const res = await locateSymbolsWithLayout({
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
        const { text, files, ...facts } = res;
        return scriptResult({ text, ...facts } satisfies ScriptOutput<"locate">, {
          ...facts,
          ...cardDetails(text, files),
        });
      } catch (err) {
        throwIfAborted(signal);
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  registerCodeMapTool(pi, {
    name: "outline",
    label: "Code Outline",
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
      const parsed = await Promise.all(
        params.paths.map(async (rawPath) => {
          throwIfAborted(signal);
          try {
            const abs = resolveToolPath(cwd, rawPath);
            if (statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
              const res = await outlineDirectory(abs, rawPath, { maxDepth: params.maxDepth, filter: params.filter, signal });
              const render = (maxChars?: number) => formatDirectoryOutline(res, maxChars);
              return { ok: true as const, path: rawPath, render, fullText: render() };
            }
            const res = await outlineFile(abs, {
              displayPath: rawPath,
              maxDepth: params.maxDepth,
              filter: params.filter,
            });
            const render = (maxChars?: number) => formatOutline(res, { maxChars });
            return { ok: true as const, path: rawPath, render, fullText: render() };
          } catch (err) {
            throwIfAborted(signal);
            return {
              ok: false as const,
              fullText: `${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }),
      );
      throwIfAborted(signal);

      const budgets = allocateBlockBudgets(
        parsed.map((p) => p.fullText.length),
        DEFAULT_OUTLINE_BUDGET_CHARS,
      );
      const blocks = parsed.map((p, i): OutputBlock => {
        if (p.ok) {
          const text = p.fullText.length > budgets[i] ? p.render(budgets[i]) : p.fullText;
          return { text, file: { path: p.path } };
        }
        return { text: clampText(p.fullText, budgets[i]) };
      });
      const successCount = parsed.filter((p) => p.ok).length;
      const joined = joinFileBlocks(blocks);

      const facts = { files: params.paths.length, succeeded: successCount };
      return batchScriptResult({ text: joined.text, ...facts } satisfies ScriptOutput<"outline">, {
        ...facts,
        ...cardDetails(joined.text, joined.files),
      });
    },
  });

  registerCodeMapTool(pi, {
    name: "read_slice",
    label: "Read Slice",
    promptSnippet: "Read symbols/ranges from one or more files (anchors:true for files you will edit)",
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

      // Each file's targets and dependency options belong in its files[] entry.
      if (params.files) {
        if (
          params.path !== undefined ||
          params.symbols !== undefined ||
          params.ranges !== undefined ||
          params.bundle !== undefined
        ) {
          return errorResult(
            "read_slice cannot mix `files[]` with top-level `path`, `symbols`, `ranges`, or `bundle`; put each file's targets inside `files[]`.",
          );
        }
        const preliminary = await Promise.all(
          params.files.map(async (item) => {
            throwIfAborted(signal);
            try {
              const abs = resolveToolPath(cwd, item.path);
              const hasSpec =
                Boolean(item.symbols && item.symbols.length > 0) ||
                Boolean(item.ranges && item.ranges.length > 0);
              const sliceOpts = {
                displayPath: item.path,
                symbols: item.symbols,
                ranges: item.ranges,
                bundle: item.bundle,
                wholeFile: !hasSpec,
                anchors: item.anchors ?? params.anchors ?? false,
                hashLen,
                contextLines: item.contextLines ?? params.contextLines ?? 0,
                maxChars: DEFAULT_SLICE_BUDGET_CHARS,
              };
              const res = await readSliceWithLayout(abs, sliceOpts);
              return { ok: true as const, abs, sliceOpts, res };
            } catch (err) {
              throwIfAborted(signal);
              return {
                ok: false as const,
                errorText: `${item.path}: ${err instanceof Error ? err.message : String(err)}`,
              };
            }
          }),
        );
        throwIfAborted(signal);

        const budgets = allocateBlockBudgets(
          preliminary.map((p) => (p.ok ? p.res.text.length : p.errorText.length)),
          DEFAULT_SLICE_BUDGET_CHARS,
        );

        const blocks: OutputBlock[] = [];
        const files: ScriptOutput<"read_slice">["files"] = [];
        let successCount = 0;
        let totalSlices = 0;
        let anyTruncated = false;

        for (let i = 0; i < preliminary.length; i++) {
          const p = preliminary[i];
          if (!p.ok) {
            const error = clampText(p.errorText, budgets[i]);
            blocks.push({ text: error });
            files.push({ ok: false, path: params.files[i].path, error });
            if (error !== p.errorText) anyTruncated = true;
            continue;
          }
          successCount++;
          const res = p.res.text.length > budgets[i]
            ? await readSliceWithLayout(p.abs, { ...p.sliceOpts, ...p.res.snapshot, maxChars: budgets[i] })
            : p.res;
          blocks.push(res);
          files.push(sliceFileOutput(res));
          totalSlices += res.resolvedRanges.length;
          if (res.truncated) anyTruncated = true;
        }

        const joined = joinFileBlocks(blocks);

        const facts = { slices: totalSlices, truncated: anyTruncated };
        const output = { text: joined.text, files, ...facts } satisfies ScriptOutput<"read_slice">;
        return batchScriptResult(output, {
          files: params.files.length,
          succeeded: successCount,
          ...facts,
          ...cardDetails(joined.text, joined.files),
        });
      }

      // Single-file mode
      if (!params.path) {
        return errorResult("read_slice requires either `path` (with symbols/ranges) or `files[]`.");
      }

      try {
        throwIfAborted(signal);
        const abs = resolveToolPath(cwd, params.path);
        const res = await readSliceWithLayout(abs, {
          displayPath: params.path,
          symbols: params.symbols,
          ranges: params.ranges,
          bundle: params.bundle,
          anchors: params.anchors ?? false,
          hashLen,
          contextLines: params.contextLines ?? 0,
          maxChars: DEFAULT_SLICE_BUDGET_CHARS,
        });
        throwIfAborted(signal);
        const facts = { slices: res.resolvedRanges.length, truncated: res.truncated };
        const output = { text: res.text, files: [sliceFileOutput(res)], ...facts } satisfies ScriptOutput<"read_slice">;
        return scriptResult(output, {
          ...facts,
          missingSymbols: res.missingSymbols,
          ...cardDetails(res.text, [{ ...res.file, offset: 0 }]),
        });
      } catch (err) {
        throwIfAborted(signal);
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });
}
