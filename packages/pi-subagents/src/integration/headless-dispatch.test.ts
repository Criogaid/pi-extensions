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
import assert from "node:assert/strict";
import { it, mock } from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import { RESULT_MESSAGE_TYPE } from "../pi/names.ts";
import { launchedSessions } from "./fixtures/launch-receipt.ts";

const injected = {
  modelRuntime: undefined as ModelRuntime | undefined,
  child: undefined as AgentSession | undefined,
};
const originalEnv = process.env;
mock.module("@earendil-works/pi-coding-agent", {
  namedExports: {
    ...sdk,
    VERSION: "1.10.0",
    createAgentSession: async (options: CreateAgentSessionOptions) => {
      const result = await sdk.createAgentSession({
        ...options,
        modelRuntime: injected.modelRuntime,
      });
      injected.child = result.session;
      return result;
    },
  },
});
const { default: subagent } = await import("../index.ts");

async function withHeadlessParent(
  run: (parent: AgentSession, faux: ReturnType<typeof fauxProvider>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-headless-"));
  try {
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    process.env = { ...originalEnv };
    process.env.PI_CODING_AGENT_DIR = agentDir;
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
      assert.equal(parent.extensionRunner.hasUI(), false);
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
    process.env = originalEnv;
    await rm(root, { recursive: true, force: true });
  }
}

for (const stopReason of ["stop", "error"] as const) {
  it(`reports a subagent ${stopReason} reply through explicit wait from a headless SDK parent`, {
    timeout: 30000,
  }, async () => {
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
      assert.equal(receipt.isError, false);
      assert.equal(receipt.usage, undefined);
      assert.equal(receipt.content.length, 1);
      assert.ok(receipt.content[0].type === "text");
      assert.match(receipt.content[0].text, /Started 1 background run/);
      assert.deepEqual(launchedSessions(receipt), [injected.child?.sessionId]);
      const result = parent.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === "wait",
      );
      const contextTokens = injected.child?.getContextUsage()?.tokens;
      assert.ok(typeof contextTokens === "number" && contextTokens > 0);
      assert.ok(result?.role === "toolResult");
      assert.equal(result.content.length, 1);
      assert.ok(contentText(result.content).includes(childOutput));
      const { details } = result;
      assert.ok(
        details && typeof details === "object" && "runs" in details && Array.isArray(details.runs),
      );
      assert.equal(details.runs.length, 1);
      assert.partialDeepStrictEqual(result, {
        isError: false,
        content: [{ type: "text" }],
        details: {
          runs: [{ status: stopReason === "error" ? "failed" : "done", usage: { contextTokens } }],
        },
      });
      assert.equal(
        parent.messages.some(
          (message) => message.role === "custom" && message.customType === RESULT_MESSAGE_TYPE,
        ),
        false,
      );
    });
  });
}

for (const action of ["complete", "abort"] as const) {
  it(`keeps a headless prompt open for a late result until ${action}`, {
    timeout: 30000,
  }, async (t) => {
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
        await t.waitFor(() => assert.equal(parent.getLastAssistantText(), progress));
        assert.equal(parent.isStreaming, true);
        if (action === "abort") {
          await parent.abort();
          await prompt;
          assert.equal(parent.isStreaming, false);
        }
      } finally {
        child.resolve();
      }
      await prompt;
      await t.waitFor(() => {
        const results = parent.messages.filter(
          (message) => message.role === "custom" && message.customType === RESULT_MESSAGE_TYPE,
        );
        assert.equal(results.length, 1);
        const [result] = results;
        assert.ok(
          result.role === "custom" &&
            typeof result.content === "string" &&
            result.content.includes(childText),
        );
      });
      assert.equal(received.length, action === "abort" ? 0 : 1);
      if (action !== "abort") assert.ok(received[0].includes(childText));
      assert.equal(
        parent.getLastAssistantText(),
        action === "abort" ? progress : "Review complete",
      );
      assert.equal(parent.isStreaming, false);
    });
  });
}
