import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "mcp__fixture__ping",
    label: "Fixture MCP",
    description: "Identify the extension that provides an MCP tool.",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "Provider executed" }], details: {} }),
  });
}
