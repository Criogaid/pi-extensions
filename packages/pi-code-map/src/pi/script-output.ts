import { type Static, Type } from "typebox";
import type { ReadSliceResult } from "../core/slice.ts";

const EXACT = { additionalProperties: false } as const;
const COUNT = Type.Integer({ minimum: 0 });
const TEXT = { text: Type.String() };
const LINE_NUMBER = Type.Number({ minimum: 1, multipleOf: 1, maximum: Number.MAX_SAFE_INTEGER });

export const LINE_RANGE_SCHEMA = Type.Object({ start: LINE_NUMBER, end: LINE_NUMBER }, EXACT);

const SLICE_FILE_SUCCESS_SCHEMA = Type.Object({
  ok: Type.Literal(true),
  path: Type.String(),
  totalLines: COUNT,
  shownRanges: Type.Array(LINE_RANGE_SCHEMA, {
    description: "Inclusive source ranges in output order, including previewed lines.",
  }),
  missingSymbols: Type.Array(Type.String()),
  truncated: Type.Boolean(),
}, EXACT);

const SLICE_FILE_ERROR_SCHEMA = Type.Object({
  ok: Type.Literal(false),
  path: Type.String(),
  error: Type.String(),
}, EXACT);

export const SCRIPT_OUTPUT_SCHEMAS = {
  locate: Type.Object({
    ...TEXT,
    totalDefs: COUNT,
    totalRefs: COUNT,
    omittedBodies: COUNT,
    candidateFiles: COUNT,
    truncated: Type.Boolean(),
  }, EXACT),
  outline: Type.Object({
    ...TEXT,
    files: Type.Integer({ minimum: 1, description: "Number of requested paths." }),
    succeeded: COUNT,
  }, EXACT),
  read_slice: Type.Object({
    ...TEXT,
    files: Type.Array(Type.Union([SLICE_FILE_SUCCESS_SCHEMA, SLICE_FILE_ERROR_SCHEMA]), {
      description: "Per-file outcomes in request order.",
    }),
    slices: Type.Integer({ minimum: 0, description: "Resolved slices, including those omitted by the text budget." }),
    truncated: Type.Boolean(),
  }, EXACT),
};

export type ScriptOutput<T extends keyof typeof SCRIPT_OUTPUT_SCHEMAS> = Static<(typeof SCRIPT_OUTPUT_SCHEMAS)[T]>;
type AnyScriptOutput = ScriptOutput<keyof typeof SCRIPT_OUTPUT_SCHEMAS>;

export function sliceFileOutput(slice: ReadSliceResult): Static<typeof SLICE_FILE_SUCCESS_SCHEMA> {
  return {
    ok: true,
    path: slice.path,
    totalLines: slice.totalLines,
    shownRanges: slice.shownRanges.map(({ start, end }) => ({ start, end })),
    missingSymbols: [...slice.missingSymbols],
    truncated: slice.truncated,
  };
}

export function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

export function scriptResult<Details>(output: AnyScriptOutput, details: Details) {
  return { content: textContent(output.text), structuredContent: output, details };
}

export function batchScriptResult<Details extends { readonly succeeded: number }>(
  output: AnyScriptOutput,
  details: Details,
) {
  return details.succeeded === 0
    ? { isError: true, content: textContent(output.text), details }
    : { isError: false, ...scriptResult(output, details) };
}
