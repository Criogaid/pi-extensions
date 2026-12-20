import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  createWriteToolDefinition,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { mutationToolBase, type MutationToolEnvironment } from "../mutation-runner.ts";
import { throwIfCancelled } from "../error-text.ts";
import { unwritableTextError } from "../../core/text.ts";
import {
  MUTATION_CARD_SHOWN,
  NO_NET_CHANGE,
  reportLines,
  renderCardBody,
  renderToolError,
  renderUnverifiedOutput,
  splitReport,
} from "../render/cards.ts";
import type { MutationOutcome } from "../mutation-result.ts";
import type { ReportDetails } from "../report.ts";
import { filePathField } from "../schema.ts";
import { noArgumentProduct } from "../argument-validation.ts";

const writeSchema = Type.Object(
  {
    path: filePathField(),
    content: Type.String({
      description: "Complete file content, written exactly as supplied, including line endings.",
    }),
    mode: Type.Union([
      Type.Literal("create", { description: "Fail if the target already exists." }),
      Type.Literal("overwrite", { description: "Fail if the target does not exist." }),
    ]),
  },
  { additionalProperties: false },
);

type WriteParams = Static<typeof writeSchema>;
/** write shows the built-in card; its report states every fact. */
type WriteMutationDetails = object;
type WriteRenderContext = Parameters<
  NonNullable<ReturnType<typeof createWriteToolDefinition>["renderCall"]>
>[2];

export function makeWriteOverride(env: MutationToolEnvironment) {
  const builtin = createWriteToolDefinition(env.cwd);
  return {
    ...mutationToolBase({
      ...env,
      tool: "write",
      schema: writeSchema,
      description:
        "Write a complete file in create or overwrite mode. Creates missing parent directories. Use edit or replace for partial changes.",
      promptSnippet: "Write complete file content to a path",
      check: (args, report) => {
        // Raw arguments may be any JSON value; reading a field of a non-object gives undefined, which the checks reject.
        const content = (args as { content?: unknown } | null)?.content;
        const unwritable = typeof content === "string" ? unwritableTextError(content) : undefined;
        if (unwritable) report("content", unwritable.message);
        return noArgumentProduct;
      },
      async run(
        params,
        { publish, signal },
      ): Promise<MutationOutcome<WriteMutationDetails, "write">> {
        throwIfCancelled(signal);
        const commit = await publish(params.content, { mode: params.mode });
        return {
          commit,
          details: {},
          facts: { tool: "write" },
        };
      },
    }),
    renderCall(args: WriteParams, theme: Theme, context: WriteRenderContext) {
      // biome-ignore lint/style/noNonNullAssertion: Pi's built-in write tool always defines renderCall.
      return builtin.renderCall!(args, theme, context);
    },
    renderResult(
      result: AgentToolResult<(Partial<WriteMutationDetails> & Partial<ReportDetails>) | undefined>,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: WriteRenderContext,
    ) {
      if (context.isError)
        return renderToolError(result, "write", theme, options.expanded, context);
      const { report, content } = splitReport(result, "write");
      if (content.length && content === result.content)
        return renderUnverifiedOutput(content, report, options.expanded, theme, context);
      const status =
        report?.publication === "NOT_PUBLISHED" ? [theme.fg("success", NO_NET_CHANGE)] : [];
      const facts = report
        ? reportLines(report, theme, MUTATION_CARD_SHOWN, {
            expanded: options.expanded,
            cwd: context.cwd,
          })
        : [];
      if (status.length || facts.length) return renderCardBody(status, theme, context, facts);
      // biome-ignore lint/style/noNonNullAssertion: Pi's built-in write tool always defines renderResult.
      return builtin.renderResult!({ ...result, details: undefined }, options, theme, context);
    },
  };
}
