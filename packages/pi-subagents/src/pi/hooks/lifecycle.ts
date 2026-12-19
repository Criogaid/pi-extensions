import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { sanitizeInline } from "../../generated/terminal-text.ts";
import { modelRef, modelsPrompt, readModelChoices } from "../models.ts";
import { MODELS_SECTION, SESSION_ENTRY_TYPE, SUBAGENT_TOOL } from "../names.ts";
import { parseSessionSpec, type SessionSpec } from "../spec.ts";
import type { SubagentRuntime } from "../runtime.ts";

/** Follows the parent's branch, lists the configured models each turn and delivers background results. */
export function registerLifecycleHooks(pi: ExtensionAPI, runtime: SubagentRuntime): void {
  // ---- Lifecycle: sessions follow the parent's branch ----

  const restoreWarningWidget = "subagent-restore-warning";

  /** Release the sessions of the previous branch and take up those recorded on the current one. */
  function followBranch(ctx: ExtensionContext): Promise<void> {
    runtime.context = ctx;
    runtime.status.attach(ctx.hasUI ? ctx.ui : undefined);
    const specs = new Map<string, SessionSpec>();
    const problems: string[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY_TYPE) continue;
      const spec = parseSessionSpec(entry.data);
      if (typeof spec === "string") problems.push(sanitizeInline(`${entry.id}: ${spec}`));
      else specs.set(spec.id, spec);
    }
    const message =
      problems.length > 0
        ? `Skipped invalid subagent session records:\n${problems.join("\n")}`
        : undefined;
    if (ctx.mode === "tui") {
      // Pi clears chat after session_tree (interactive-mode.js:1616–1627, 4845–4861).
      // The editor widget survives that redraw (interactive-mode.js:2051–2056).
      ctx.ui.setWidget(
        restoreWarningWidget,
        message ? (_tui, theme) => new Text(theme.fg("warning", message), 1, 0) : undefined,
      );
    } else if (message) {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(`${message}\n`);
    }
    return runtime.registry.replaceBranch(specs.values());
  }

  pi.on("session_start", (_event, ctx) => followBranch(ctx));

  // /tree moves to another branch of the same session, without a session_start.
  pi.on("session_tree", (_event, ctx) => followBranch(ctx));

  // ---- Models: the ones the user set up, listed for the main agent each turn ----

  pi.on("before_agent_start", (event, ctx) => {
    runtime.context = ctx;
    runtime.delivery.started();
    if (!pi.getActiveTools().includes(SUBAGENT_TOOL)) return;
    let section: string | undefined;
    try {
      const choices = readModelChoices(ctx.cwd, ctx.isProjectTrusted());
      if (choices.length > 0) {
        section = modelsPrompt(choices, new Set(ctx.modelRegistry.getAvailable().map(modelRef)));
      }
    } catch (error) {
      section = `The models the user set up for ${SUBAGENT_TOOL} runs could not be read: ${error instanceof Error ? error.message : String(error)} Tell the user. Until it is fixed, a new run that gives a model, or starts an agent that gives one, fails unless the run or its agent also gives thinking; leave model out to use the current one.`;
    }
    if (section) event.systemPromptOptions.sections[MODELS_SECTION] = section;
  });

  // ---- Delivery: background results reach the main agent once, together ----

  pi.on("agent_start", () => runtime.delivery.started());

  pi.on("input", () => runtime.delivery.inputReceived());

  // turn_end still has the parent's abort signal. Waiting in agent_before_settle would swallow Esc.
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || event.toolResults.length > 0 || event.continue) return;
    return runtime.delivery.joinAtTurnEnd(
      runtime.registry.activeRuns(),
      () => ctx.hasPendingMessages(),
      ctx.signal,
    );
  });

  pi.on("agent_before_settle", (event) => {
    if (!runtime.delivery.hasPending || event.outcome !== "completed") return;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", ...runtime.resultMessage(runtime.delivery.take()) },
      ],
      continue: true,
    };
  });

  // Results that finished after the run's last chance; after Esc they join the conversation without a turn.
  pi.on("agent_settled", (event) => {
    runtime.delivery.settled(event.aborted);
  });

  pi.on("session_shutdown", async () => {
    try {
      runtime.status.detach();
    } finally {
      await runtime.registry.replaceBranch();
    }
  });
}
