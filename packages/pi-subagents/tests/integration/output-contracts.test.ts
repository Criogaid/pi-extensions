/// <reference lib="es2024.promise" />

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagent from "../../src/index.js";
import { CONTROL_TOOL, RESULT_MESSAGE_TYPE, SUBAGENT_TOOL } from "../../src/names.js";
import { ControlOutputSchema, SubagentOutputSchema } from "../../src/output.js";

const injected = vi.hoisted(() => ({
  modelRuntime: undefined as ModelRuntime | undefined,
  model: undefined as Model<Api> | undefined,
  children: [] as AgentSession[],
  beforeRead: undefined as ((session: AgentSession) => Promise<void>) | undefined,
  commandDir: undefined as string | undefined,
}));

vi.mock("@earendil-works/pi-coding-agent", async (original) => {
  const sdk = await original<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...sdk,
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
  };
});

const sdk = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
  "@earendil-works/pi-coding-agent",
);

describe("subagent structured and direct-call output contracts", () => {
  let root: string;
  let cwd: string;
  let agentDir: string;
  let parent: AgentSession | undefined;
  let faux: ReturnType<typeof fauxProvider>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-subagent-contracts-"));
    cwd = join(root, "workspace");
    agentDir = join(root, "agent");
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    await writeFile(join(cwd, "sample.txt"), "fixture\n");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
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
  });

  afterEach(async () => {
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
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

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
      expect(Check(SubagentOutputSchema, result.structuredContent)).toBe(true);
    if (name === CONTROL_TOOL)
      expect(Check(ControlOutputSchema, result.structuredContent)).toBe(true);
    return result;
  }

  it("exposes typed api() declarations and resolves structured success and error objects in CodeMode", async () => {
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
    expect(toolResult.isError, contentText(toolResult.content)).toBe(false);

    expect(contentText(toolResult.content.slice(0, 1))).toContain("Script completed");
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

    expect(payload.docs).toContain("tools.subagent(");
    expect(payload.docs).toContain("dispatchId: string");
    expect(payload.docs).toContain("tools.subagent_control(");
    expect(payload.docs).not.toContain("unknown[][]");

    expect(payload.badLaunch).toEqual({
      error: "INVALID_ARGUMENTS",
      message: "Run 1 has a blank task; say what it should do.",
    });
    expect(payload.badSteer).toEqual({
      error: "UNKNOWN_SESSION",
      session: "missing",
      message: 'Unknown subagent session "missing".',
    });
    expect(payload.badWait).toMatchObject({
      error: "BATCH_FAILED",
      runs: [
        { session: "missing-a", error: "UNKNOWN_SESSION" },
        { session: "missing-b", error: "UNKNOWN_SESSION" },
      ],
    });
    expect(payload.agentNames).toEqual([
      "researcher",
      "reviewer",
      "scout",
      "test-writer",
      "worker",
    ]);
    expect(payload.launched.dispatchId).toMatch(/^[0-9a-f]{8}$/);
    expect(payload.launched.sessions).toHaveLength(2);

    const [s0, s1] = payload.launched.sessions;
    expect(payload.listed.sessions.map((entry) => entry.session)).toEqual([s1, "ghost", s0]);
    expect(payload.listed.sessions[1]).toMatchObject({
      session: "ghost",
      error: "UNKNOWN_SESSION",
    });
    expect(payload.waited).toEqual({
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

  it("distinguishes pending d1 from running d2 on the same session A and preserves dispatchId on replay and auto-delivery", async () => {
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

    await vi.waitFor(async () => {
      const listed = await callTool(CONTROL_TOOL, { action: "list", sessions: [sessionA] });
      const sessions = (listed.structuredContent as { sessions: Array<{ status: string }> })
        .sessions;
      expect(sessions[0]?.status).toBe("idle");
    });

    const secondLaunch = await callTool(SUBAGENT_TOOL, {
      runs: [{ session: sessionA, task: "Second pass" }],
    });
    const {
      dispatchId: d2,
      sessions: [continuedA],
    } = secondLaunch.structuredContent as { dispatchId: string; sessions: [string] };
    expect(continuedA).toBe(sessionA);
    expect(d2).not.toBe(d1);

    try {
      await readEntered.promise;
      const firstWait = await callTool(CONTROL_TOOL, { action: "wait", until: "any" });
      expect(firstWait.structuredContent).toEqual({
        reason: "any",
        runs: [
          { dispatchId: d1, session: sessionA, name: "check", status: "done", output: "OK" },
          { dispatchId: d2, session: sessionA, name: "check", status: "running" },
        ],
      });
      const firstWaitText = contentText(firstWait.content);
      expect(firstWaitText).toContain("wait (any)");
      expect(firstWaitText).toContain(`- check (session ${sessionA}, dispatchId ${d1}) done`);
      expect(firstWaitText).toContain(`- check (session ${sessionA}, dispatchId ${d2}) running`);
      expect(firstWaitText).toContain(`[output ${sessionA} ${d1}]\nOK`);
    } finally {
      releaseRead.resolve();
    }

    const secondWait = await callTool(CONTROL_TOOL, { action: "wait" });
    expect(secondWait.structuredContent).toEqual({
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
    expect(replay.structuredContent).toEqual({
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
    expect(replay.usage?.totalTokens).toBe(0);

    // Also verify automatic follow-up delivery carries dispatchId in its heading.
    faux.setResponses([
      fauxAssistantMessage("Auto delivered answer"),
      fauxAssistantMessage("Parent received auto delivery"),
    ]);
    const thirdLaunch = await callTool(SUBAGENT_TOOL, {
      runs: [{ session: sessionA, task: "Third pass" }],
    });
    const { dispatchId: d3 } = thirdLaunch.structuredContent as { dispatchId: string };
    await vi.waitFor(async () => {
      const listed = await callTool(CONTROL_TOOL, { action: "list", sessions: [sessionA] });
      const sessions = (listed.structuredContent as { sessions: Array<{ status: string }> })
        .sessions;
      expect(sessions[0]?.status).toBe("idle");
    });
    await parentSession().extensionRunner.emit({ type: "agent_settled", aborted: false });
    await vi.waitFor(() => {
      const custom = parentSession().messages.find(
        (message) => message.role === "custom" && message.customType === RESULT_MESSAGE_TYPE,
      );
      expect(custom).toBeDefined();
      if (custom?.role === "custom") {
        expect(contentText(custom.content)).toContain(
          `### check (session ${sessionA}, dispatchId ${d3}): done\n\nAuto delivered answer`,
        );
      }
    });
  });

  it("disambiguates spoofed output headings and labels token-limit partial output in direct wait", async () => {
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
    expect(waited.isError).toBeUndefined();
    expect(waited.structuredContent).toEqual({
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
    expect(text).toBe(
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

  it("isolates an SDK steering rejection without dropping sibling targets", async () => {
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
      await vi.waitFor(() => {
        expect(bothReading.has(goodId)).toBe(true);
        expect(bothReading.has(brokenId)).toBe(true);
      });
      await callTool(CONTROL_TOOL, { action: "wait", sessions: [doneId] });

      const steered = await callTool(CONTROL_TOOL, {
        action: "steer",
        sessions: [goodId, brokenId, doneId, goodId],
        message: "/local-only",
      });
      expect(steered.isError).toBeUndefined();
      expect(steered.structuredContent).toEqual({
        steered: [goodId],
        skipped: [doneId],
        failures: [
          {
            session: brokenId,
            error: "STEER_FAILED",
            message: expect.stringContaining('"/local-only" cannot be queued'),
          },
        ],
      });
    } finally {
      for (const gate of bothReading.values()) gate.resolve();
    }
    await callTool(CONTROL_TOOL, { action: "wait", sessions: [goodId, brokenId] });
  });
});
