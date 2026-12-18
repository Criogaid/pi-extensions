import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readPluginConfig } from "./generated/config.ts";
import { parseConfig } from "./pi/config.ts";
import { registerCatalogProviders } from "./pi/providers/catalog-providers.ts";

export default async function modelCatalog(pi: ExtensionAPI): Promise<void> {
  const agentDir = getAgentDir();
  const config = readPluginConfig({
    baseDir: agentDir,
    plugin: "pi-model-catalog",
    legacyFile: resolve(agentDir, "model-catalog.json"),
    parse: parseConfig,
  });
  if (!config) return;
  registerCatalogProviders(pi, agentDir, config);
}
