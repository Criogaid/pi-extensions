import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stream } from "./provider.ts";
import { clearSession, endTurn, sessionStats, startTurn } from "./session.ts";

export default function openAIWS(pi: ExtensionAPI) {
  pi.registerProvider("openai", {
    api: "openai-responses",
    streamSimple(model, context, options) {
      if (model.api !== "openai-responses")
        throw new Error("Expected openai-responses");
      return stream({ ...model, api: "openai-responses" }, context, options);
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
      const report = sessionStats(ctx.sessionManager.getSessionId());
      if (!report) {
        ctx.ui.notify("当前会话暂无 OpenAI WebSocket 统计。", "info");
        return;
      }
      const { stats, seconds } = report;
      const last = stats.lastUpload;
      ctx.ui.notify(
        [
          seconds
            ? `OpenAI WebSocket 暂停，${seconds} 秒后可重试（当前使用 HTTP SSE）`
            : "OpenAI WebSocket 已启用",
          `新建连接 ${stats.created}，复用 ${stats.reused}，重连 ${stats.reconnects}`,
          `完整请求 ${stats.full}，增量请求 ${stats.delta}`,
          ...(last
            ? [
                `压缩协商 ${last.compressed ? "permessage-deflate" : "未启用"}`,
                `上次上行 ${last.payloadBytes} B → ${last.writtenBytes} B`,
                `累计上行 ${stats.totalPayloadBytes} B → ${stats.totalWrittenBytes} B`,
              ]
            : []),
          `上次输入 ${stats.lastInput} 条，WS 失败 ${stats.failures} 次，SSE 回退 ${stats.fallbacks} 次`,
        ].join("\n"),
        "info",
      );
    },
  });
}
