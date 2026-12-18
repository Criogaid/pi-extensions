/// <reference lib="es2024.promise" />

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import subagent from "../../src/index.js";
import { RESULT_MESSAGE_TYPE } from "../../src/names.js";
import { launchedSessions } from "./fixtures/launch-receipt.js";

const injected = vi.hoisted(() => ({
  modelRuntime: undefined as ModelRuntime | undefined,
  child: undefined as AgentSession | undefined,
}));
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
  const sdk = await original<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...sdk,
    createAgentSession: async (options: CreateAgentSessionOptions) => {
      const result = await sdk.createAgentSession({
        ...options,
        modelRuntime: injected.modelRuntime,
      });
      injected.child = result.session;
      return result;
    },
  };
});
const sdk = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
  "@earendil-works/pi-coding-agent",
);

async function withHeadlessParent(
  run: (parent: AgentSession, faux: ReturnType<typeof fauxProvider>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-headless-"));
  try {
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        cacheWarming: "off",
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );

    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
    injected.modelRuntime = modelRuntime;

    const settingsManager = sdk.SettingsManager.create(cwd, agentDir);
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noThemes: true,
      extensionFactories: [subagent],
    });
    await resourceLoader.reload();
    const { session: parent } = await sdk.createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel(),
      sessionManager: sdk.SessionManager.inMemory(),
    });
    try {
      await parent.bindExtensions({});
      expect(parent.extensionRunner.hasUI()).toBe(false);
      await run(parent, faux);
    } finally {
      try {
        await parent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        parent.dispose();
      }
    }
  } finally {
    injected.modelRuntime = undefined;
    injected.child = undefined;
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

it.each(["stop", "error"] as const)(
  "reports a subagent %s reply through explicit wait from a headless SDK parent",
  async (stopReason) => {
    await withHeadlessParent(async (parent, faux) => {
      const childOutput = "Offline subagent completed its task.";
      faux.setResponses(
        Array.from({ length: 5 }, () => ({ messages }) => {
          if (!getCurrentTools(messages).some(({ name }) => name === "subagent")) {
            return fauxAssistantMessage(childOutput, { stopReason });
          }
          const last = messages.at(-1);
          if (last?.role !== "toolResult") {
            return fauxAssistantMessage(
              fauxToolCall(
                "subagent",
                { runs: [{ task: "Reply with the result" }] },
                { id: "dispatch" },
              ),
              { stopReason: "toolUse" },
            );
          }
          if (last.toolCallId === "dispatch") {
            return fauxAssistantMessage(
              fauxToolCall(
                "subagent_control",
                { action: "wait", sessions: launchedSessions(last) },
                { id: "wait" },
              ),
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("Done delegating.");
        }),
      );
      await parent.prompt("Delegate a task");

      const receipt = parent.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === "dispatch",
      );
      if (receipt?.role !== "toolResult") throw new Error("Missing launch receipt");
      expect(receipt.isError).toBe(false);
      expect(receipt.usage).toBeUndefined();
      expect(receipt.content).toEqual([
        { type: "text", text: expect.stringContaining("Started 1 background run") },
      ]);
      expect(launchedSessions(receipt)).toEqual([injected.child?.sessionId]);
      const result = parent.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === "wait",
      );
      const contextTokens = injected.child?.getContextUsage()?.tokens;
      expect(contextTokens).toBeGreaterThan(0);
      expect(result).toMatchObject({
        isError: false,
        content: [{ type: "text", text: expect.stringContaining(childOutput) }],
        details: {
          runs: [{ status: stopReason === "error" ? "failed" : "done", usage: { contextTokens } }],
        },
      });
      expect(
        parent.messages.some(
          (message) => message.role === "custom" && message.customType === RESULT_MESSAGE_TYPE,
        ),
      ).toBe(false);
    });
  },
);

it.each(["complete", "abort"] as const)(
  "keeps a headless prompt open for a late result until %s",
  async (action) => {
    await withHeadlessParent(async (parent, faux) => {
      const child = Promise.withResolvers<void>();
      const received: string[] = [];
      const childText = "Delayed child evidence";
      const progress = "Review in progress";
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("subagent", { runs: [{ task: "Review" }] }, { id: "dispatch" }),
          {
            stopReason: "toolUse",
          },
        ),
        ...Array.from({ length: 3 }, () => async ({ messages }: TranscriptContext) => {
          if (!getCurrentTools(messages).some(({ name }) => name === "subagent")) {
            await child.promise;
            return fauxAssistantMessage(childText);
          }
          const last = messages.at(-1);
          if (last?.role === "toolResult") return fauxAssistantMessage(progress);
          if (last?.role === "user") received.push(contentText(last.content));
          return fauxAssistantMessage("Review complete");
        }),
      ]);

      const prompt = parent.prompt("Delegate a review");
      try {
        await vi.waitFor(() => expect(parent.getLastAssistantText()).toBe(progress));
        expect(parent.isStreaming).toBe(true);
        if (action === "abort") {
          await parent.abort();
          await prompt;
          expect(parent.isStreaming).toBe(false);
        }
      } finally {
        child.resolve();
      }
      await prompt;
      await vi.waitFor(() => {
        const results = parent.messages.filter(
          (message) => message.role === "custom" && message.customType === RESULT_MESSAGE_TYPE,
        );
        expect(results).toMatchObject([{ content: expect.stringContaining(childText) }]);
      });
      expect(received).toEqual(action === "abort" ? [] : [expect.stringContaining(childText)]);
      expect(parent.getLastAssistantText()).toBe(action === "abort" ? progress : "Review complete");
      expect(parent.isStreaming).toBe(false);
    });
  },
);
