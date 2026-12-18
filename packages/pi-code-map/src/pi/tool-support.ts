import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TObject } from "typebox";
import { throwIfAborted } from "../core/abort.ts";
import { type Failure, formatFailure } from "../core/errors.ts";
import { FILE_BLOCK_SEPARATOR } from "../core/output-layout.ts";
import { clampText, splitBudget, utf8Bytes } from "../core/text.ts";
import { textContent } from "./script-output.ts";

/** Request provider strict JSON Schema sampling when supported; fall back gracefully otherwise. */
export const STRICT_SAMPLING = {
  type: "json_schema",
  strict: "prefer",
} as const;

/** The whole request failed and has no items to report. */
export function requestFailure(failure: Failure) {
  const text = formatFailure(failure);
  return {
    isError: true,
    content: textContent(text),
    structuredContent: { ...failure },
    details: { error: text },
  };
}

/** The error of a batch without any success. One item keeps its own code. */
export function batchFailure(failures: readonly Failure[]): Failure {
  return failures.length === 1
    ? failures[0]
    : {
        error: "BATCH_FAILED",
        message: `All ${failures.length} items failed. Each item has its own error.`,
      };
}

/** Budget in bytes per block of a batch joined by blank lines. */
export function allocateBlockBudgets(sizes: readonly number[], totalBytes: number): number[] {
  const separatorBytes = (sizes.length - 1) * FILE_BLOCK_SEPARATOR.length;
  return splitBudget(sizes, totalBytes - separatorBytes);
}

/** Text of a failed batch: the failure of the whole batch first, then that of each item. */
export function failedBatchText(
  failure: Failure,
  itemTexts: readonly string[],
  maxBytes: number,
): string {
  const heading = itemTexts.length > 1 ? `${formatFailure(failure)}\n` : "";
  const budgets = allocateBlockBudgets(itemTexts.map(utf8Bytes), maxBytes - utf8Bytes(heading));
  return (
    heading + itemTexts.map((text, i) => clampText(text, budgets[i])).join(FILE_BLOCK_SEPARATOR)
  );
}

export function registerCodeMapTool<TParams extends TObject, Details>(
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
