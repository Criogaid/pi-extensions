import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import activate from "../index.ts";

it("loads and migrates settings lazily only for trusted project hooks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-sd-project-hook-"));
  const agent = join(root, "agent");
  const enabled = join(root, "enabled");
  const inherited = join(root, "inherited");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(agent);
  mkdirSync(inherited);
  mkdirSync(join(enabled, ".pi"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agent;
  const globalConfig = join(agent, "extensions", "pi-shell-distill", "config.json");
  const projectConfig = join(enabled, ".pi", "extensions", "pi-shell-distill", "config.json");
  const projectSettings = join(enabled, ".pi", "settings.json");
  const legacy = JSON.stringify({ shellDistill: { enabled: true }, other: 1 });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ shellDistill: { enabled: false } }));
  writeFileSync(projectSettings, legacy);

  type Hook = (event: ToolResultEvent, context: ExtensionContext) => unknown;
  const hooks = new Map<string, Hook>();
  type Start = (event: SessionStartEvent, context: ExtensionContext) => unknown;
  let start: Start | undefined;
  const pi: Pick<ExtensionAPI, "on" | "registerCommand"> = {
    on(event, handler) {
      if (event === "tool_result") hooks.set(event, handler as Hook);
      if (event === "session_start") start = handler as Start;
      return () => {
        hooks.delete(event);
      };
    },
    registerCommand() {},
  };
  // Registration calls only these two methods. The callback reads only the working directory and trust state.
  activate(pi as ExtensionAPI);
  const hook = hooks.get("tool_result");
  assert.ok(hook);
  const event: ToolResultEvent = {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "project-settings",
    input: { command: "run-build" },
    content: [{ type: "text", text: "\u001b[31mBuild output\u001b[0m" }],
    isError: false,
    details: undefined,
  };

  const context = (cwd: string, trusted: boolean) =>
    ({ cwd, isProjectTrusted: () => trusted }) as ExtensionContext;
  const trusted = context(enabled, true);
  const untrusted = context(enabled, false);
  assert.ok(start);
  await start({ type: "session_start", reason: "startup" }, trusted);
  assert.equal(await hook({ ...event, toolName: "custom" }, trusted), undefined);
  assert.equal(existsSync(globalConfig), false);
  assert.equal(existsSync(projectConfig), false);
  assert.equal(await hook(event, untrusted), undefined);
  assert.equal(readFileSync(projectSettings, "utf8"), legacy);
  assert.equal(existsSync(projectConfig), false);
  assert.deepEqual(JSON.parse(readFileSync(globalConfig, "utf8")), { enabled: false });
  assert.equal(await hook(event, context(inherited, true)), undefined);
  assert.deepEqual(await hook(event, trusted), {
    content: [{ type: "text", text: "Build output" }],
  });
  assert.deepEqual(JSON.parse(readFileSync(projectConfig, "utf8")), { enabled: true });
  assert.deepEqual(JSON.parse(readFileSync(projectSettings, "utf8")), { other: 1 });
  assert.equal(await hook(event, untrusted), undefined);

  writeFileSync(projectSettings, legacy);
  writeFileSync(projectConfig, JSON.stringify({ enabled: false }));
  assert.ok(await hook(event, trusted));
  await start({ type: "session_start", reason: "new" }, trusted);
  assert.equal(await hook(event, trusted), undefined);
  assert.deepEqual(JSON.parse(readFileSync(projectSettings, "utf8")), { other: 1 });
});
