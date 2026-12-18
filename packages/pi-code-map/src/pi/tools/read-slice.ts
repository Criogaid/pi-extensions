import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { throwIfAborted } from "../../core/abort.ts";
import { failureOf, formatFailure } from "../../core/errors.ts";
import { resolveToolPath } from "../../core/lines.ts";
import { LOCAL_BUNDLE } from "../../core/local-dependencies.ts";
import { joinFileBlocks, type OutputBlock } from "../../core/output-layout.ts";
import { pagePlan, planSlices, renderPlan } from "../../core/slice.ts";
import { clampText, utf8Bytes } from "../../core/text.ts";
import { codeMapBudgets } from "../budgets.ts";
import { cardDetails, codeMapRenderers } from "../render/cards.ts";
import {
  failedItem,
  LINE_RANGE_SCHEMA,
  SCRIPT_OUTPUT_SCHEMAS,
  sliceFileOutput,
  sliceOutput,
  textContent,
} from "../script-output.ts";
import {
  allocateBlockBudgets,
  batchFailure,
  failedBatchText,
  registerCodeMapTool,
  requestFailure,
  STRICT_SAMPLING,
} from "../tool-support.ts";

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

export function registerReadSliceTool(
  pi: ExtensionAPI,
  getSessionHashLen: (ctx: ExtensionContext) => number,
): void {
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
