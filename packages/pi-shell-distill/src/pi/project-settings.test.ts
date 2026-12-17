import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { registerShellDistill } from "./index.ts";

it("applies project settings to the registered tool_result hook using ctx.cwd", async (t) => {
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
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ shellDistill: { enabled: false } }));
  writeFileSync(join(enabled, ".pi", "settings.json"), JSON.stringify({ shellDistill: { enabled: true } }));

  type Hook = (event: ToolResultEvent, context: ExtensionContext) => unknown;
  const hooks = new Map<string, Hook>();
  const pi: Pick<ExtensionAPI, "on" | "registerCommand"> = {
    on(event, handler) {
      if (event === "tool_result") hooks.set(event, handler as Hook);
      return () => { hooks.delete(event); };
    },
    registerCommand() {},
  };
  // 注册时仅调用这两个方法，回调只读取 ctx.cwd。
  registerShellDistill(pi as ExtensionAPI);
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

  assert.equal(await hook(event, { cwd: inherited } as ExtensionContext), undefined);
  assert.deepEqual(await hook(event, { cwd: enabled } as ExtensionContext), {
    content: [{ type: "text", text: "Build output" }],
  });
});
