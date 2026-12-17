import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stream } from "./provider.ts";
import { clearSession, endTurn, sessionStats, startTurn } from "./session.ts";

export default function openAIWS(pi: ExtensionAPI) {
  pi.registerProvider("openai", {
    api: "openai-responses",
    streamSimple(model, context, options) {
      if (model.api !== "openai-responses")
        throw new Error("Expected openai-responses");
      return stream(model, context, options);
    },
  });
  pi.on("agent_start", (_event, ctx) =>
    startTurn(ctx.sessionManager.getSessionId()),
  );
  pi.on("agent_settled", (_event, ctx) =>
    endTurn(ctx.sessionManager.getSessionId()),
  );
  pi.on("model_select", (_event, ctx) =>
    startTurn(ctx.sessionManager.getSessionId()),
  );
  pi.on("session_shutdown", (_event, ctx) =>
    clearSession(ctx.sessionManager.getSessionId()),
  );
  pi.registerCommand("ws", {
    description:
      "Show OpenAI WebSocket connections, incremental requests, and fallbacks for this session",
    async handler(_args, ctx) {
      const report = sessionStats(ctx.sessionManager.getSessionId());
      if (!report) {
        ctx.ui.notify(
          "No OpenAI WebSocket statistics available for this session yet.",
          "info",
        );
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
