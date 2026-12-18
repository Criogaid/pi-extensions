import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stream } from "./pi/providers/openai.ts";
import { registerWsCommand } from "./pi/commands/ws.ts";
import { clearSession, endTurn, startTurn } from "./pi/session.ts";

export default function openAIWS(pi: ExtensionAPI) {
  pi.registerProvider("openai", {
    api: "openai-responses",
    streamSimple(model, context, options) {
      if (model.api !== "openai-responses") throw new Error("Expected openai-responses");
      return stream(model, context, options);
    },
  });
  pi.on("agent_start", (_event, ctx) => startTurn(ctx.sessionManager.getSessionId()));
  pi.on("agent_settled", (_event, ctx) => endTurn(ctx.sessionManager.getSessionId()));
  pi.on("model_select", (_event, ctx) => startTurn(ctx.sessionManager.getSessionId()));
  pi.on("session_shutdown", (_event, ctx) => clearSession(ctx.sessionManager.getSessionId()));
  registerWsCommand(pi);
}
