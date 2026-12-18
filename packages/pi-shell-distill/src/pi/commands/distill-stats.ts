import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DistillSessionStats } from "../session-state.ts";

function formatDeltaSummary(orig: number, dist: number, includeSavedWord: boolean): string {
  const saved = orig - dist;
  const pct = orig > 0 ? Math.round((Math.abs(saved) / orig) * 100) : 0;
  const approxTok = Math.round(Math.abs(saved) / 4);
  if (saved >= 0) {
    return `${orig}→${dist} chars (-${pct}%, ~${approxTok} tok${includeSavedWord ? " saved" : ""})`;
  }
  return `${orig}→${dist} chars (+${pct}%, ~+${approxTok} tok${includeSavedWord ? " added" : ""})`;
}

/** Registers /distill-stats, which reports this session's savings per tool. */
export function registerDistillStatsCommand(pi: ExtensionAPI, stats: DistillSessionStats): void {
  pi.registerCommand("distill-stats", {
    description: "Show pi-shell-distill session token-saving statistics",
    handler: async (_args, ctx) => {
      const entries = Object.entries(stats.byTool);
      if (entries.length === 0) {
        ctx.ui.notify("pi-shell-distill: no shell or codemode tool results recorded yet.", "info");
        return;
      }
      let totalOrig = 0;
      let totalDist = 0;
      const lines = entries.map(([name, s]) => {
        totalOrig += s.originalChars;
        totalDist += s.distilledChars;
        return `${name}: ${s.changedCalls}/${s.calls} distilled, ${formatDeltaSummary(s.originalChars, s.distilledChars, false)}`;
      });
      lines.push(`TOTAL: ${formatDeltaSummary(totalOrig, totalDist, true)}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
