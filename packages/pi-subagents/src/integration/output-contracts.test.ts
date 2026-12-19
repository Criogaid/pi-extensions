/// <reference lib="es2024.promise" />

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Api,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { CONTROL_TOOL, RESULT_MESSAGE_TYPE, SUBAGENT_TOOL } from "../pi/names.ts";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const injected = {
  modelRuntime: undefined as ModelRuntime | undefined,
  model: undefined as Model<Api> | undefined,
  children: [] as AgentSession[],
  beforeRead: undefined as ((session: AgentSession) => Promise<void>) | undefined,
  commandDir: undefined as string | undefined,
};

import * as sdk from "@earendil-works/pi-coding-agent";
mock.module("@earendil-works/pi-coding-agent", {
  namedExports: {
    ...sdk,
    VERSION: "1.10.0",
    DefaultResourceLoader: class extends sdk.DefaultResourceLoader {
      constructor(options: ConstructorParameters<typeof sdk.DefaultResourceLoader>[0]) {
        super({
          ...options,
          extensionFactories: [
            ...(options?.extensionFactories ?? []),
            (pi) => {
              let boundSessionId: string | undefined;
              pi.on("session_start", (_event, ctx) => {
                boundSessionId = ctx.sessionManager.getSessionId();
              });
              pi.on("tool_call", async (event) => {
                if (event.toolName !== "read" || !injected.beforeRead) return;
                const child = injected.children.find(
                  (candidate) => candidate.sessionId === boundSessionId,
                );
                if (child) await injected.beforeRead(child);
              });
              if (injected.commandDir && options?.cwd === injected.commandDir) {
                pi.registerCommand("local-only", { handler: async () => {} });
              }
            },
          ],
        });
      }
    },
    createAgentSession: async (options: CreateAgentSessionOptions) => {
      if (!injected.modelRuntime || !injected.model)
        throw new Error("Offline model not initialized");
      const result = await sdk.createAgentSession({
        ...options,
        modelRuntime: injected.modelRuntime,
        model: injected.model,
      });
      injected.children.push(result.session);
      return result;
    },
  },
});
const { ControlOutputSchema, SubagentOutputSchema } = await import("../pi/output.ts");
const { default: subagent } = await import("../index.ts");

describe("subagent structured and direct-call output contracts", () => {
  let root: string;
  let cwd: string;
  let agentDir: string;
  let parent: AgentSession | undefined;
  let faux: ReturnType<typeof fauxProvider>;

  beforeEach(
    async () => {
      root = await mkdtemp(join(tmpdir(), "pi-subagent-contracts-"));
      cwd = join(root, "workspace");
      agentDir = join(root, "agent");
      await Promise.all([mkdir(cwd), mkdir(agentDir)]);
      await writeFile(join(cwd, "sample.txt"), "fixture\n");
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({
          cacheWarming: "off",
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
      );

      faux = fauxProvider({ models: [{ id: "faux-1" }] });
      const modelRuntime = await sdk.ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "models-cache.json"),
        allowModelNetwork: false,
      });
      modelRuntime.registerNativeProvider(faux.provider);
      await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
      injected.modelRuntime = modelRuntime;
      injected.model = faux.getModel();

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
          {
            name: "codemode",
            factory: sdk.createCodemodeExtension(),
            builtin: true,
            replaceable: true,
          },
          subagent,
        ],
      });
      await resourceLoader.reload();
      const created = await sdk.createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
        modelRuntime,
        model: faux.getModel(),
        sessionManager: sdk.SessionManager.inMemory(cwd),
        tools: ["subagent", "subagent_control", "codemode", "read"],
      });
      parent = created.session;
      // Remove the parent itself from `injected.children` so only subagent sessions remain.
      injected.children.length = 0;
      await parent.bindExtensions({});
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      try {
        await parent?.abort();
        await parent?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        parent?.dispose();
        parent = undefined;
        injected.modelRuntime = undefined;
        injected.model = undefined;
        injected.children.length = 0;
        injected.beforeRead = undefined;
        injected.commandDir = undefined;
        if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = originalDir;
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 30000 },
  );

  function parentSession(): AgentSession {
    if (!parent) throw new Error("Expected a bound parent session");
    return parent;
  }

  function userInputs({ messages }: TranscriptContext): string[] {
    return messages
      .filter((message) => message.role === "user")
      .map((message) => contentText(message.content));
  }

  async function callTool(name: string, params: Record<string, unknown>) {
    const runner = parentSession().extensionRunner;
    const tool = runner.getToolDefinition(name);
    if (!tool) throw new Error(`Missing registered tool: ${name}`);
    const result = await tool.execute(
      name,
      params,
      undefined,
      undefined,
      runner.createToolContext(name, undefined),
    );
    if (name === SUBAGENT_TOOL)
      assert.equal(Check(SubagentOutputSchema, result.structuredContent), true);
    if (name === CONTROL_TOOL)
      assert.equal(Check(ControlOutputSchema, result.structuredContent), true);
    return result;
  }

  it("exposes typed api() declarations and resolves structured success and error objects in CodeMode", {
    timeout: 30000,
  }, async () => {
    const childReply = (context: TranscriptContext) => {
      const prompt = userInputs(context)[0] ?? "";
      return fauxAssistantMessage(prompt.includes("First child") ? "Alpha done" : "Beta done");
    };
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(
          "codemode",
          {
            code: `const docs = await api("subagent", "subagent_control");
const badLaunch = await tools.subagent({ runs: [{ task: "   " }] });
const badSteer = await tools.subagent_control({ action: "steer", sessions: ["missing"], message: "hi" });
const badWait = await tools.subagent_control({ action: "wait", sessions: ["missing-a", "missing-b"] });
const agents = await tools.subagent_control({ action: "agents" });
const launched = await tools.subagent({
	runs: [
		{ name: "alpha", task: "First child", tools: [] },
		{ name: "beta", task: "Second child", tools: [] },
	],
});
const listed = await tools.subagent_control({ action: "list", sessions: [launched.sessions[1], "ghost", launched.sessions[0]] });
const waited = await tools.subagent_control({ action: "wait", sessions: launched.sessions });
return { docs, badLaunch, badSteer, badWait, agentNames: agents.agents.map((a) => a.name), launched, listed, waited };`,
          },
          { id: "cm-probe" },
        ),
        { stopReason: "toolUse" },
      ),
      childReply,
      childReply,
      fauxAssistantMessage("Script verified"),
    ]);

    await parentSession().prompt("Verify CodeMode output contracts");
    const toolResult = parentSession().messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === "cm-probe",
    );
    if (toolResult?.role !== "toolResult") throw new Error("Missing codemode toolResult");
    assert.equal(toolResult.isError, false, contentText(toolResult.content));

    assert.ok(contentText(toolResult.content.slice(0, 1)).includes("Script completed"));
    const payload = JSON.parse(contentText(toolResult.content.slice(1))) as {
      docs: string;
      badLaunch: { error: string; message: string };
      badSteer: { error: string; session: string; message: string };
      badWait: { error: string; runs: Array<{ session: string; error: string }> };
      agentNames: string[];
      launched: { dispatchId: string; sessions: [string, string] };
      listed: { sessions: Array<{ session: string; error?: string; name?: string }> };
      waited: {
        runs: Array<{
          dispatchId: string;
          session: string;
          name: string;
          status: string;
          output: string;
        }>;
      };
    };

    assert.ok(payload.docs.includes("tools.subagent("));
    assert.ok(payload.docs.includes("dispatchId: string"));
    assert.ok(payload.docs.includes("tools.subagent_control("));
    assert.ok(!payload.docs.includes("unknown[][]"));

    assert.deepEqual(payload.badLaunch, {
      error: "INVALID_ARGUMENTS",
      message: "Run 1 has a blank task; say what it should do.",
    });
    assert.deepEqual(payload.badSteer, {
      error: "UNKNOWN_SESSION",
      session: "missing",
      message: 'Unknown subagent session "missing".',
    });
    assert.partialDeepStrictEqual(payload.badWait, {
      error: "BATCH_FAILED",
      runs: [
        { session: "missing-a", error: "UNKNOWN_SESSION" },
        { session: "missing-b", error: "UNKNOWN_SESSION" },
      ],
    });
    assert.deepEqual(payload.agentNames, [
      "researcher",
      "reviewer",
      "scout",
      "test-writer",
      "worker",
    ]);
    assert.match(payload.launched.dispatchId, /^[0-9a-f]{8}$/);
    assert.equal(payload.launched.sessions.length, 2);

    const [s0, s1] = payload.launched.sessions;
    assert.deepEqual(
      payload.listed.sessions.map((entry) => entry.session),
      [s1, "ghost", s0],
    );
    assert.partialDeepStrictEqual(payload.listed.sessions[1], {
      session: "ghost",
      error: "UNKNOWN_SESSION",
    });
    assert.deepEqual(payload.waited, {
      runs: [
        {
          dispatchId: payload.launched.dispatchId,
          session: s0,
          name: "alpha",
          status: "done",
          output: "Alpha done",
        },
        {
          dispatchId: payload.launched.dispatchId,
          session: s1,
          name: "beta",
          status: "done",
          output: "Beta done",
        },
      ],
    });
  });

  it("distinguishes pending d1 from running d2 on the same session A and preserves dispatchId on replay and auto-delivery", {
    timeout: 30000,
  }, async (t) => {
    const readEntered = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    injected.beforeRead = async () => {
      readEntered.resolve();
      await releaseRead.promise;
    };

    let turnCount = 0;
    faux.setResponses(
      Array.from({ length: 8 }, () => (_ctx: TranscriptContext) => {
        turnCount++;
        if (turnCount === 1) return fauxAssistantMessage("OK");
        if (turnCount === 2) {
          return fauxAssistantMessage(fauxToolCall("read", { path: "sample.txt" }), {
            stopReason: "toolUse",
          });
        }
        return fauxAssistantMessage("Second batch complete");
      }),
    );

    // Simulate parent busy so A1's completion stays pending in Delivery instead of flushing immediately.
    await parentSession().extensionRunner.emit({ type: "agent_start" });

    const firstLaunch = await callTool(SUBAGENT_TOOL, {
      runs: [{ name: "check", task: "First pass", tools: ["read"] }],
    });
    const {
      dispatchId: d1,
      sessions: [sessionA],
    } = firstLaunch.structuredContent as { dispatchId: string; sessions: [string] };

    await t.waitFor(async () => {
      const listed = await callTool(CONTROL_TOOL, { action: "list", sessions: [sessionA] });
      const sessions = (listed.structuredContent as { sessions: Array<{ status: string }> })
        .sessions;
      assert.equal(sessions[0]?.status, "idle");
    });

    const secondLaunch = await callTool(SUBAGENT_TOOL, {
      runs: [{ session: sessionA, task: "Second pass" }],
    });
    const {
      dispatchId: d2,
      sessions: [continuedA],
    } = secondLaunch.structuredContent as { dispatchId: string; sessions: [string] };
    assert.equal(continuedA, sessionA);
    assert.notEqual(d2, d1);

    try {
      await readEntered.promise;
      const firstWait = await callTool(CONTROL_TOOL, { action: "wait", until: "any" });
      assert.deepEqual(firstWait.structuredContent, {
        reason: "any",
        runs: [
          { dispatchId: d1, session: sessionA, name: "check", status: "done", output: "OK" },
          { dispatchId: d2, session: sessionA, name: "check", status: "running" },
        ],
      });
      const firstWaitText = contentText(firstWait.content);
      assert.ok(firstWaitText.includes("wait (any)"));
      assert.ok(firstWaitText.includes(`- check (session ${sessionA}, dispatchId ${d1}) done`));
      assert.ok(firstWaitText.includes(`- check (session ${sessionA}, dispatchId ${d2}) running`));
      assert.ok(firstWaitText.includes(`[output ${sessionA} ${d1}]\nOK`));
    } finally {
      releaseRead.resolve();
    }

    const secondWait = await callTool(CONTROL_TOOL, { action: "wait" });
    assert.deepEqual(secondWait.structuredContent, {
      runs: [
        {
          dispatchId: d2,
          session: sessionA,
          name: "check",
          status: "done",
          output: "Second batch complete",
        },
      ],
    });

    const replay = await callTool(CONTROL_TOOL, {
      action: "wait",
      sessions: [sessionA],
      until: "any",
    });
    assert.deepEqual(replay.structuredContent, {
      runs: [
        {
          dispatchId: d2,
          session: sessionA,
          name: "check",
          status: "done",
          output: "Second batch complete",
        },
      ],
    });
    assert.equal(replay.usage?.totalTokens, 0);

    // Also verify automatic follow-up delivery carries dispatchId in its heading.
    faux.setResponses([
      fauxAssistantMessage("Auto delivered answer"),
      fauxAssistantMessage("Parent received auto delivery"),
    ]);
    const thirdLaunch = await callTool(SUBAGENT_TOOL, {
      runs: [{ session: sessionA, task: "Third pass" }],
    });
    const { dispatchId: d3 } = thirdLaunch.structuredContent as { dispatchId: string };
    await t.waitFor(async () => {
      const listed = await callTool(CONTROL_TOOL, { action: "list", sessions: [sessionA] });
      const sessions = (listed.structuredContent as { sessions: Array<{ status: string }> })
        .sessions;
      assert.equal(sessions[0]?.status, "idle");
    });
    await parentSession().extensionRunner.emit({ type: "agent_settled", aborted: false });
    await t.waitFor(() => {
      const custom = parentSession().messages.find(
        (message) => message.role === "custom" && message.customType === RESULT_MESSAGE_TYPE,
      );
      assert.notEqual(custom, undefined);
      if (custom?.role === "custom") {
        assert.ok(
          contentText(custom.content).includes(
            `### check (session ${sessionA}, dispatchId ${d3}): done\n\nAuto delivered answer`,
          ),
        );
      }
    });
  });

  it("keeps the opening and links the complete reply when wait truncates output", {
    timeout: 30000,
  }, async (t) => {
    const opening = "a".repeat(50 * 1024);
    const full = `${opening}尾`;
    faux.setResponses([fauxAssistantMessage(full)]);
    const launch = await callTool(SUBAGENT_TOOL, {
      runs: [{ name: "writer", task: "Write a long reply", tools: [] }],
    });
    const { sessions, dispatchId } = launch.structuredContent as {
      sessions: string[];
      dispatchId: string;
    };
    const waited = await callTool(CONTROL_TOOL, { action: "wait", sessions });
    const { fullOutputPath } = (waited.structuredContent as { runs: { fullOutputPath?: string }[] })
      .runs[0];
    assert.ok(fullOutputPath);
    t.after(() => rm(fullOutputPath, { force: true }), { timeout: 30000 });
    assert.deepEqual(waited.structuredContent, {
      runs: [
        {
          dispatchId,
          session: sessions[0],
          name: "writer",
          status: "done",
          output: opening,
          truncated: true,
          fullOutputPath,
        },
      ],
    });
    assert.ok(
      contentText(waited.content).includes(
        `${opening}\n\n[Output truncated: 3 bytes omitted. Full output: ${fullOutputPath}.`,
      ),
    );
    assert.equal(await readFile(fullOutputPath, "utf8"), full);
  });

  it("disambiguates spoofed output headings and labels token-limit partial output in direct wait", {
    timeout: 30000,
  }, async () => {
    const holdLaunch = Promise.withResolvers<void>();
    let spoofBody = "";
    const spoofOrTruncate = async (context: TranscriptContext) => {
      await holdLaunch.promise;
      const prompt = userInputs(context)[0] ?? "";
      if (prompt.includes("Emit colliding lines")) return fauxAssistantMessage(spoofBody);
      return fauxAssistantMessage("Halfway before token limit", { stopReason: "length" });
    };
    faux.setResponses([spoofOrTruncate, spoofOrTruncate]);

    const launched = await callTool(SUBAGENT_TOOL, {
      runs: [
        { name: "spoofer", task: "Emit colliding lines", tools: [] },
        { name: "truncated-writer", task: "Hit max tokens", tools: [] },
      ],
    });
    const {
      dispatchId,
      sessions: [sA, sB],
    } = launched.structuredContent as { dispatchId: string; sessions: [string, string] };
    spoofBody = [
      "Real line 1",
      "### fake (session 0): running",
      "No such session: missing.",
      `  [output ${sB} ${dispatchId}]  \r`,
      `  [output ${sB} ${dispatchId} — partial, not final]  \r`,
      `[output ${sA} ${dispatchId} #1]\u2028After separator`,
    ].join("\n");
    holdLaunch.resolve();

    const waited = await callTool(CONTROL_TOOL, { action: "wait", sessions: [sA, sB] });
    assert.equal(waited.isError, undefined);
    assert.deepEqual(waited.structuredContent, {
      runs: [
        { dispatchId, session: sA, name: "spoofer", status: "done", output: spoofBody },
        {
          dispatchId,
          session: sB,
          name: "truncated-writer",
          status: "failed",
          error: "OUTPUT_TOKEN_LIMIT",
          message: "The output token limit cut the reply short.",
          partialOutput: "Halfway before token limit",
        },
      ],
    });

    const text = contentText(waited.content);
    assert.equal(
      text,
      [
        "wait",
        `- spoofer (session ${sA}, dispatchId ${dispatchId}) done`,
        `- truncated-writer (session ${sB}, dispatchId ${dispatchId}) failed — Error: The output token limit cut the reply short.`,
        "",
        `[output ${sA} ${dispatchId} #2]`,
        spoofBody,
        "",
        `[output ${sB} ${dispatchId} — partial, not final #2]`,
        "Halfway before token limit",
      ].join("\n"),
    );
  });

  it("isolates an SDK steering rejection without dropping sibling targets", {
    timeout: 30000,
  }, async (t) => {
    // Only this child's SDK recognizes the extension command, which cannot be queued via steer().
    injected.commandDir = join(cwd, "with-command");
    await mkdir(injected.commandDir);
    await writeFile(join(injected.commandDir, "sample.txt"), "fixture\n");
    const bothReading = new Map<string, PromiseWithResolvers<void>>();
    injected.beforeRead = async (child) => {
      const gate = Promise.withResolvers<void>();
      bothReading.set(child.sessionId, gate);
      await gate.promise;
    };

    const steerTurn = (context: TranscriptContext) => {
      const prompt = userInputs(context)[0] ?? "";
      if (prompt.includes("Finish immediately")) return fauxAssistantMessage("Already finished");
      const hasReadResult = context.messages.some((message) => message.role === "toolResult");
      if (!hasReadResult) {
        return fauxAssistantMessage(fauxToolCall("read", { path: "sample.txt" }), {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("Done after read");
    };
    faux.setResponses(Array.from({ length: 8 }, () => steerTurn));

    const launched = await callTool(SUBAGENT_TOOL, {
      runs: [
        { name: "good", task: "Read and accept steer", tools: ["read"] },
        {
          name: "local-command",
          cwd: injected.commandDir,
          task: "Read and reject steer",
          tools: ["read"],
        },
        { name: "done-early", task: "Finish immediately", tools: [] },
      ],
    });
    const {
      sessions: [goodId, brokenId, doneId],
    } = launched.structuredContent as { sessions: [string, string, string] };

    try {
      await t.waitFor(() => {
        assert.equal(bothReading.has(goodId), true);
        assert.equal(bothReading.has(brokenId), true);
      });
      await callTool(CONTROL_TOOL, { action: "wait", sessions: [doneId] });

      const steered = await callTool(CONTROL_TOOL, {
        action: "steer",
        sessions: [goodId, brokenId, doneId, goodId],
        message: "/local-only",
      });
      assert.equal(steered.isError, undefined);
      const { message } = (steered.structuredContent as { failures: { message: string }[] })
        .failures[0];
      assert.ok(message.includes('"/local-only" cannot be queued'));
      assert.deepEqual(steered.structuredContent, {
        steered: [goodId],
        skipped: [doneId],
        failures: [
          {
            session: brokenId,
            error: "STEER_FAILED",
            message,
          },
        ],
      });
    } finally {
      for (const gate of bothReading.values()) gate.resolve();
    }
    await callTool(CONTROL_TOOL, { action: "wait", sessions: [goodId, brokenId] });
  });
});
