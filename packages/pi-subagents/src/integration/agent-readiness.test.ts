import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { it, mock } from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";

const injected = { runtime: undefined as ModelRuntime | undefined };
const originalEnv = process.env;
mock.module("@earendil-works/pi-coding-agent", {
  namedExports: {
    ...sdk,
    VERSION: "1.10.0",
    createAgentSession: (options: CreateAgentSessionOptions) =>
      sdk.createAgentSession({ ...options, modelRuntime: injected.runtime }),
  },
});
const { default: subagent } = await import("../index.ts");

it("does not wait for an unrelated connecting MCP server when dispatching scout", {
  timeout: 30000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-readiness-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const started = join(root, "started");
  const release = join(root, "release");
  let parent: AgentSession | undefined;
  try {
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    process.env = { ...originalEnv };
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const server = `const fs=require('fs'),rl=require('readline'); fs.writeFileSync(process.argv[1],'started'); rl.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line); if(r.id===undefined)return; const send=()=>{if(!fs.existsSync(process.argv[2]))return setTimeout(send,20); let result=r.method==='initialize'?{protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'slow',version:'1'}}:r.method==='tools/list'?{tools:[]} : {}; console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));};send();});`;
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { slow: { command: process.execPath, args: ["-e", server, started, release] } },
      }),
    );
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    let issued = false;
    faux.setResponses(
      Array.from({ length: 12 }, () => async (context) => {
        if (getCurrentTools(context.messages).some((tool) => tool.name === "subagent") && !issued) {
          issued = true;
          return fauxAssistantMessage(
            fauxToolCall(
              "subagent",
              { runs: [{ agent: "scout", task: "inspect" }] },
              { id: "dispatch" },
            ),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("done");
      }),
    );
    const runtime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "cache.json"),
      allowModelNetwork: false,
    });
    runtime.registerNativeProvider(faux.provider);
    await runtime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
    injected.runtime = runtime;
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [
        { name: "mcp", factory: sdk.createMcpExtension(), builtin: true, replaceable: true },
        subagent,
      ],
    });
    await resourceLoader.reload();
    parent = (
      await sdk.createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
        modelRuntime: runtime,
        model: faux.getModel(),
        sessionManager: sdk.SessionManager.inMemory(),
      })
    ).session;
    sdk.initTheme("dark", false);
    await parent.bindExtensions({});
    await t.waitFor(async () => assert.equal(await readFile(started, "utf8"), "started"), {
      timeout: 10000,
    });
    const prompt = parent.prompt("delegate");
    let completedBeforeRelease = false;
    try {
      await t.waitFor(
        () =>
          assert.equal(
            parent?.messages.some((m) => m.role === "toolResult" && m.toolCallId === "dispatch"),
            true,
          ),
        { timeout: 2000 },
      );
      completedBeforeRelease = true;
    } catch {
      // Inspect the actual result after releasing the server.
    } finally {
      await writeFile(release, "go");
      await prompt;
    }
    const result = parent.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "dispatch",
    );
    assert.equal(issued, true);
    assert.ok(result?.role === "toolResult");
    assert.equal(result.isError, false);
    assert.equal(result.content.length, 1);
    assert.ok(result.content[0].type === "text");
    assert.match(result.content[0].text, /Started 1 background run/);
    assert.equal(completedBeforeRelease, true);
  } finally {
    await writeFile(release, "go");
    if (parent) {
      await parent.abort();
      await parent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      parent.dispose();
    }
    process.env = originalEnv;
    await rm(root, { recursive: true, force: true });
  }
});
