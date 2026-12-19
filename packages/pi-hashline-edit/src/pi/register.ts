import {
  type ExtensionAPI,
  type ExtensionContext,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { createRenderArguments } from "./argument-validation.ts";
import type { HashlineEditConfig } from "./config.ts";
import { outputBudgetsFor } from "./budgets.ts";
import { makeEditOverride } from "./tools/edit.ts";
import { makeReadOverride } from "./tools/read.ts";
import { makeGrepOverride } from "./tools/grep.ts";
import { makeReplaceTool } from "./tools/replace.ts";
import { makeWriteOverride } from "./tools/write.ts";
import { createActionFusionScheduler, observeFusionToolCall } from "./action-fusion.ts";
import { runAlone } from "./mutation-runner.ts";
import { registerFusionCards, withMutationStatus } from "./render/fusion-card.ts";
import type { ToolGuidelines } from "./schema.ts";
import { NEXT_GUIDELINE } from "./report-schema.ts";

export function registerTools(pi: ExtensionAPI, ctx: ExtensionContext, config: HashlineEditConfig) {
  // Pi exposes the active model through a live getter, including after a model switch.
  const budgets = () => outputBudgetsFor(ctx.model?.contextWindow);
  // Saved then_run cards render even when Action Fusion is off.
  const cards = registerFusionCards(pi);
  cards.start(ctx);
  const schedule = config.actionFusion ? createActionFusionScheduler(cards.report) : runAlone;
  if (config.actionFusion) pi.on("tool_call", observeFusionToolCall);
  // Pi restores built-in selections before session_start, and activates pending extension tools
  // on registration. A branch which has never seen replace can still gain it on first install.
  const active = pi.getActiveTools();
  const narrowed = pi
    .getAllTools()
    .some(({ name }) => ["read", "edit", "write"].includes(name) && !active.includes(name));
  let restored = false;
  let knownReplace = false;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    restored = true;
    const { toolsAdded, toolsRemoved } = entry.message;
    if (
      toolsAdded?.some(({ name }) => name === "replace") ||
      toolsRemoved?.some(({ name }) => name === "replace")
    ) {
      knownReplace = true;
      break;
    }
  }
  const tools = new Map<
    string,
    Pick<ToolDefinition, "parameters" | "promptSnippet" | "promptGuidelines">
  >();
  // Every tool returns a report; Pi prints this shared guideline once.
  const register = <TParams extends TSchema, TDetails, TState>(
    tool: ToolDefinition<TParams, TDetails, TState> & ToolGuidelines,
  ) => {
    const { renderCall, renderResult } = tool;
    const coerce = createRenderArguments(tool.parameters);
    // Renderers may see partial or invalid arguments while streaming; they read every field defensively.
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
    tools.set(registered.name, registered);
  };
  const registerMutation = <TParams extends TSchema, TDetails>(
    tool: ToolDefinition<TParams, TDetails> & ToolGuidelines,
  ) => register(config.actionFusion ? withMutationStatus(tool) : tool);
  const env = { cwd: ctx.cwd, config, budgets };
  const mutationEnv = { ...env, schedule };
  registerMutation(makeWriteOverride(mutationEnv));
  registerMutation(makeEditOverride(mutationEnv));
  registerMutation({ ...makeReplaceTool(mutationEnv), defaultActive: !narrowed && !knownReplace });

  const autoResizeImages = SettingsManager.inMemory(pi.getSettings()).getImageAutoResize();
  register(makeReadOverride(env, autoResizeImages));
  const grep = makeGrepOverride(env);
  register(grep);
  // A late override of grep inherits the inactive built-in's selection on a fresh session.
  if (
    !restored &&
    !narrowed &&
    !active.includes(grep.name) &&
    pi.getAllTools().some((tool) => tool.name === grep.name && tool.parameters === grep.parameters)
  ) {
    pi.setActiveTools([...pi.getActiveTools(), grep.name]);
  }
  return { render: cards.render, tools };
}
