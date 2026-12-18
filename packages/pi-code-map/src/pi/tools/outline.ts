import { statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { throwIfAborted } from "../../core/abort.ts";
import { formatDirectoryOutline, outlineDirectory } from "../../core/directory.ts";
import { failureOf, formatFailure } from "../../core/errors.ts";
import { resolveToolPath } from "../../core/lines.ts";
import { formatOutline, outlineFile } from "../../core/outline.ts";
import { joinFileBlocks, type OutputBlock } from "../../core/output-layout.ts";
import { clampText, utf8Bytes } from "../../core/text.ts";
import { codeMapBudgets } from "../budgets.ts";
import { cardDetails, codeMapRenderers } from "../render/cards.ts";
import {
  directoryOutput,
  failedItem,
  fileOutlineOutput,
  outlineOutput,
  SCRIPT_OUTPUT_SCHEMAS,
  textContent,
} from "../script-output.ts";
import {
  allocateBlockBudgets,
  batchFailure,
  failedBatchText,
  registerCodeMapTool,
  STRICT_SAMPLING,
} from "../tool-support.ts";

export function registerOutlineTool(pi: ExtensionAPI): void {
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
}
