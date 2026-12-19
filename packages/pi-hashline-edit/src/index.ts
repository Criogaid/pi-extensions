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
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { requirePiVersion } from "./generated/host-version.ts";
import { loadConfig } from "./pi/config.ts";
import { prepareReplay } from "./pi/replay.ts";

async function activate(pi: ExtensionAPI, ctx: ExtensionContext) {
  const config = loadConfig(ctx.isProjectTrusted() ? ctx.cwd : undefined);
  if (!config.enabled) return;

  // Source installs include the tools directly. npm archives contain the precompiled entry.
  const tools = existsSync(new URL("./pi/register.ts", import.meta.url))
    ? "./pi/register.ts"
    : "../dist/register.ts";
  const { registerTools }: typeof import("./pi/register.ts") = await import(tools);
  return registerTools(pi, ctx, config);
}

export default function hashlineEdit(pi: ExtensionAPI) {
  requirePiVersion("pi-hashline-edit", "1.5.0");
  // Global extensions may load before Pi asks whether to trust the project.
  const finishReplay = prepareReplay(pi);
  let activation: ReturnType<typeof activate> | undefined;
  const start = async (
    event: SessionStartEvent | InputEvent | BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => {
    activation ??= activate(pi, ctx).then((result) => {
      for (const stop of subscriptions) stop();
      finishReplay(result?.render);
      return result;
    });
    const registration = await activation;
    // A custom message can skip input. Pi already copied the prompt options for this turn.
    if (event.type !== "before_agent_start" || !registration) return;
    const { toolSnippets, toolGuidelines } = event.systemPromptOptions;
    for (const { name, parameters } of pi.getAllTools()) {
      const tool = registration.tools.get(name);
      if (!tool || tool.parameters !== parameters) continue;
      if (tool.promptSnippet) toolSnippets[name] = tool.promptSnippet;
      if (tool.promptGuidelines) toolGuidelines[name] = [...tool.promptGuidelines];
    }
  };
  // A headless SDK reload can skip session_start. Bind before the next prompt in that case.
  const subscriptions = [
    pi.on("session_start", start),
    pi.on("input", start),
    pi.on("before_agent_start", start),
  ];
}
