import {
  type ExtensionAPI,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { createRenderArguments } from "./argument-validation.ts";
import type { HashlineEditConfig } from "./config.ts";
import { registerModelBudgets } from "./model-budgets.ts";
import { makeEditOverride } from "./edit-tool.ts";
import { makeReadOverride } from "./read-tool.ts";
import { makeGrepOverride } from "./grep-tool.ts";
import { makeReplaceTool } from "./replace-tool.ts";
import { makeWriteOverride } from "./write-tool.ts";
import { createActionFusionScheduler, observeFusionToolCall } from "./action-fusion.ts";
import { runAlone } from "./mutation-runner.ts";
import { registerFusionCards, withMutationStatus } from "./fusion-card.ts";
import type { ToolGuidelines } from "./schema.ts";
import { NEXT_GUIDELINE } from "./report-schema.ts";

export function registerTools(pi: ExtensionAPI, cwd: string, config: HashlineEditConfig) {
  const budgets = registerModelBudgets(pi);
  // Saved then_run cards render even when Action Fusion is off.
  const reportProgress = registerFusionCards(pi);
  const schedule = config.actionFusion ? createActionFusionScheduler(reportProgress) : runAlone;
  if (config.actionFusion) pi.on("tool_call", observeFusionToolCall);
  // Every tool returns a report; Pi prints this shared guideline once.
  const register = <TParams extends TSchema, TDetails, TState>(
    tool: ToolDefinition<TParams, TDetails, TState> & ToolGuidelines,
  ) => {
    const { renderCall, renderResult } = tool;
    const coerce = createRenderArguments(tool.parameters);
    const view = (args: unknown) => coerce(args) as Static<TParams>;
    const registered: ToolDefinition<TParams, TDetails, TState> = {
      ...tool,
      promptGuidelines: [...tool.promptGuidelines, NEXT_GUIDELINE],
      renderCall:
        renderCall &&
        ((args, theme, context) => {
          // Pi passes the same arguments as `args` and `context.args`.
          const viewed = view(args);
          return renderCall(viewed, theme, { ...context, args: viewed });
        }),
      renderResult:
        renderResult &&
        ((result, options, theme, context) =>
          renderResult(
            result,
            options,
            theme,
            // Error cards inspect raw arguments so coercion does not hide the caller's mistake.
            context.isError ? context : { ...context, args: view(context.args) },
          )),
    };
    pi.registerTool(registered);
  };
  const registerMutation = <TParams extends TSchema, TDetails>(
    tool: ToolDefinition<TParams, TDetails> & ToolGuidelines,
  ) => register(config.actionFusion ? withMutationStatus(tool) : tool);
  const env = { cwd, config, budgets };
  const mutationEnv = { ...env, schedule };
  registerMutation(makeWriteOverride(mutationEnv));
  registerMutation(makeEditOverride(mutationEnv));
  registerMutation(makeReplaceTool(mutationEnv));

  let autoResizeImages: boolean | undefined;
  const readAutoResize = () =>
    (autoResizeImages ??= SettingsManager.inMemory(pi.getSettings()).getImageAutoResize());
  // Pi snapshots the setting when it builds the native tool. Headless reload can skip session_start.
  pi.on("session_start", () => {
    readAutoResize();
  });
  register(makeReadOverride(env, readAutoResize));
  register(makeGrepOverride(env));
}
