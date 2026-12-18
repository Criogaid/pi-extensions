import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionStats } from "../session.ts";

/** Registers /ws, which reports this session's WebSocket transport statistics. */
export function registerWsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("ws", {
    description:
      "Show OpenAI WebSocket connections, incremental requests, and fallbacks for this session",
    async handler(_args, ctx) {
      const report = sessionStats(ctx.sessionManager.getSessionId());
      if (!report) {
        ctx.ui.notify("No OpenAI WebSocket statistics available for this session yet.", "info");
        return;
      }
      const { stats, seconds } = report;
      const last = stats.lastUpload;
      ctx.ui.notify(
        [
          seconds
            ? `OpenAI WebSocket paused (using HTTP SSE). Retry in ${seconds}s.`
            : "OpenAI WebSocket enabled",
          `Connections opened: ${stats.created}, reused: ${stats.reused}, reconnects: ${stats.reconnects}`,
          `Full requests: ${stats.full}, incremental requests: ${stats.delta}`,
          ...(last
            ? [
                `Negotiated compression: ${last.compressed ? "permessage-deflate" : "none"}`,
                `Last upload: ${last.payloadBytes} B → ${last.writtenBytes} B`,
                `Total uploaded: ${stats.totalPayloadBytes} B → ${stats.totalWrittenBytes} B`,
              ]
            : []),
          `Input items in last request: ${stats.lastInput}, WS failures: ${stats.failures}, SSE fallbacks: ${stats.fallbacks}`,
        ].join("\n"),
        "info",
      );
    },
  });
}
