import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamSimple as http } from "#ai/api/openai-responses";
import {
  clearSession,
  withTurnState,
  startTurn,
  endTurn,
  getOpenAICodexWebSocketDebugStats,
  streamSimple,
} from "./transport.ts";

export default function openAIWS(pi: ExtensionAPI) {
  pi.registerProvider("openai", {
    api: "openai-responses",
    streamSimple(model, context, options) {
      if (model.api !== "openai-responses")
        throw new Error("Expected openai-responses");
      const target = { ...model, api: "openai-responses" as const };
      if (options?.transport === "sse" || !options?.transport)
        return http(target, context, withTurnState(target, options));
      return streamSimple(target, context, options);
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
    description: "查看当前会话的 OpenAI WebSocket 连接、增量续接和回退统计",
    async handler(_args, ctx) {
      const stats = getOpenAICodexWebSocketDebugStats(
        ctx.sessionManager.getSessionId(),
      );
      if (!stats) {
        ctx.ui.notify("当前会话暂无 OpenAI WebSocket 统计。", "info");
        return;
      }
      const last = stats.lastUpload;
      ctx.ui.notify(
        [
          stats.websocketFallbackActive
            ? "已回退到 HTTP SSE"
            : "OpenAI WebSocket",
          `新建连接 ${stats.connectionsCreated}，复用 ${stats.connectionsReused}`,
          `完整请求 ${stats.fullContextRequests}，增量请求 ${stats.deltaRequests}`,
          ...(last
            ? [
                `压缩协商 ${last.compressed ? "permessage-deflate" : "未启用"}`,
                `上次上行 ${last.payloadBytes} B → ${last.writtenBytes} B`,
                `累计上行 ${stats.totalPayloadBytes} B → ${stats.totalWrittenBytes} B`,
              ]
            : []),
          `上次输入 ${stats.lastInputItems} 条，WS 失败 ${stats.websocketFailures} 次，SSE 回退 ${stats.sseFallbacks} 次`,
        ].join("\n"),
        "info",
      );
    },
  });
}
