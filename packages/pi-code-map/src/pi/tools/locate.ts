import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { throwIfAborted } from "../../core/abort.ts";
import { failureOf } from "../../core/errors.ts";
import { locateSymbolsWithLayout } from "../../core/locate.ts";
import { codeMapBudgets } from "../budgets.ts";
import { cardDetails, codeMapRenderers } from "../render/cards.ts";
import { locateOutput, SCRIPT_OUTPUT_SCHEMAS, textContent } from "../script-output.ts";
import { registerCodeMapTool, requestFailure, STRICT_SAMPLING } from "../tool-support.ts";

export function registerLocateTool(
  pi: ExtensionAPI,
  getSessionHashLen: (ctx: ExtensionContext) => number,
): void {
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
}
