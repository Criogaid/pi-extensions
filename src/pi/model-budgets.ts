/** Per-extension budgets. Tool preparation and execution share the same provider. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { outputBudgetsFor, type OutputBudgetProvider } from "./budgets.ts";

/** Pi exposes the active model through a live getter on the session context. */
export function modelBudgets(ctx: ExtensionContext): OutputBudgetProvider {
  return () => outputBudgetsFor(ctx.model?.contextWindow);
}
