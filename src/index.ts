/**
 * pi-hashline-edit extension entry.
 *
 * Overrides Pi's built-in read, grep, edit, and write. With `anchors: true`,
 * read and grep emit `LINE#HASH§content` anchors that edit uses for structured
 * operations. Write publishes whole files through the same commit layer.
 * Adds `replace` for literal or JavaScript-regex replacement across a file.
 *
 * @module pi-hashline-edit
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./pi/config.ts";
import { resolveWorkspace } from "./pi/workspace.ts";

export default async function (pi: ExtensionAPI) {
  // Reload replays history before session_start, so tools must be ready when the factory returns.
  const cwd = await resolveWorkspace(pi);
  const config = loadConfig(cwd);
  if (!config.enabled) return;

  // Source installs include the tools directly. npm archives contain the precompiled entry.
  const tools = existsSync(new URL("./pi/register.ts", import.meta.url))
    ? "./pi/register.ts"
    : "../dist/register.ts";
  const { registerTools }: typeof import("./pi/register.ts") = await import(tools);
  registerTools(pi, cwd, config);
}
