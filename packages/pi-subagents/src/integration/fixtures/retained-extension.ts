import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.on("resources_discover", () => {
    pi.registerTool({
      name: "fixture_helper",
      label: "Fixture helper",
      description: "Identify an unrelated extension that remains available to children.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "Helper executed" }], details: {} }),
    });
  });
}
