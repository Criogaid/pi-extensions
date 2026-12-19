/** Registers the unified task contract and projects branch state into context and the UI. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requirePiVersion } from "./generated/host-version.ts";
import { registerTasksCommand } from "./pi/commands/tasks.ts";
import { loadSettings } from "./pi/config.ts";
import { registerTaskContext } from "./pi/hooks/task-context.ts";
import { registerTaskPanel } from "./pi/hooks/task-panel.ts";
import type { OverlayImporter } from "./pi/render/overlay-loader.ts";
import { registerTaskTools } from "./pi/tools/tasks.ts";

export default function (pi: ExtensionAPI, importOverlay?: OverlayImporter) {
  requirePiVersion("pi-todos", "1.5.1");
  const settings = loadSettings();
  registerTaskTools(pi, settings.guidance);
  registerTasksCommand(pi);
  registerTaskPanel(pi, settings, importOverlay);
  registerTaskContext(pi, settings);
}
