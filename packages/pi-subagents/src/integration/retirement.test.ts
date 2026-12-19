/// <reference lib="es2024.promise" />

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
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
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { CONTROL_TOOL, SESSION_ENTRY_TYPE, SUBAGENT_TOOL, UI_KEY } from "../pi/names.ts";
import { spec } from "../fixtures.testing.ts";
import { launchedSessions } from "./fixtures/launch-receipt.ts";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const injected = {
  modelRuntime: undefined as ModelRuntime | undefined,
  childShutdown: undefined as (() => Promise<void>) | undefined,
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
            {
              name: "test-child-shutdown",
              factory(pi) {
                pi.on("session_shutdown", async () => {
                  const shutdown = injected.childShutdown;
                  injected.childShutdown = undefined;
                  await shutdown?.();
                });
              },
            },
          ],
        });
      }
    },
    createAgentSession: (options: CreateAgentSessionOptions) =>
      sdk.createAgentSession({ ...options, modelRuntime: injected.modelRuntime }),
  },
});
const { default: subagent } = await import("../index.ts");

function dispatch(id: string) {
  return fauxAssistantMessage(fauxToolCall(SUBAGENT_TOOL, { runs: [{ task: id }] }, { id }), {
    stopReason: "toolUse",
  });
}

function waitForDispatch(context: TranscriptContext) {
  const last = context.messages.at(-1);
  if (last?.role !== "toolResult") throw new Error("Missing launch receipt");
  return fauxAssistantMessage(
    fauxToolCall(
      CONTROL_TOOL,
      { action: "wait", sessions: launchedSessions(last) },
      { id: "wait" },
    ),
    { stopReason: "toolUse" },
  );
}

function heldResponse(text: string) {
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: response.resolve,
    respond: async () => {
      entered.resolve();
      await response.promise;
      return fauxAssistantMessage(text);
    },
  };
}

function startedBeforeCompletion(entered: Promise<void>, operation: Promise<unknown>) {
  return Promise.race([entered.then(() => true), operation.then(() => false)]);
}

function completedThisTurn(operation: Promise<unknown>) {
  return Promise.race([operation.then(() => true), setImmediate(false)]);
}

describe("subagent retirement through the SDK parent", () => {
  let root: string;
  let parent: AgentSession | undefined;
  let manager: ReturnType<typeof sdk.SessionManager.inMemory>;
  let faux: ReturnType<typeof fauxProvider>;
  let shutdownEntered: PromiseWithResolvers<void>;
  let releaseShutdown: PromiseWithResolvers<void>;
  let beforeTree: (() => Promise<void>) | undefined;
  let footer: string | undefined;
  let extensionErrors: string[];

  function shutdown(session: AgentSession) {
    return session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  }

  beforeEach(
    async () => {
      shutdownEntered = Promise.withResolvers<void>();
      releaseShutdown = Promise.withResolvers<void>();
      injected.childShutdown = async () => {
        shutdownEntered.resolve();
        await releaseShutdown.promise;
      };
      extensionErrors = [];
      footer = undefined;
      root = await mkdtemp(join(tmpdir(), "pi-subagent-retirement-"));
      const cwd = join(root, "workspace");
      const agentDir = join(root, "agent");
      await Promise.all([mkdir(cwd), mkdir(agentDir)]);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({
          cacheWarming: { mode: "off" },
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
      const settingsManager = sdk.SettingsManager.create(cwd, agentDir);
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noThemes: true,
        extensionFactories: [
          (pi) =>
            pi.on("session_tree", async () => {
              await beforeTree?.();
            }),
          subagent,
        ],
      });
      await resourceLoader.reload();
      manager = sdk.SessionManager.inMemory();
      ({ session: parent } = await sdk.createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
        modelRuntime,
        model: faux.getModel(),
        sessionManager: manager,
      }));
      sdk.initTheme("dark", false);
      await parent.bindExtensions({
        uiContext: {
          ...parent.extensionRunner.getUIContext(),
          setStatus(key, text) {
            if (key === UI_KEY) footer = text;
          },
        },
        onError: (error) => extensionErrors.push(error.error),
      });
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      releaseShutdown.resolve();
      try {
        if (parent) await shutdown(parent);
        assert.deepEqual(extensionErrors, []);
      } finally {
        parent?.dispose();
        parent = undefined;
        beforeTree = undefined;
        injected.modelRuntime = undefined;
        injected.childShutdown = undefined;
        if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = originalDir;
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 30000 },
  );

  for (const laterEvent of ["tree navigation", "parent shutdown"] as const)
    it(`makes later ${laterEvent} await the child retired by an earlier tree`, {
      timeout: 30000,
    }, async () => {
      if (!parent) throw new Error("Expected an SDK parent session");
      const session = parent;
      const secondTarget = manager.appendCustomEntry("test-branch", "second tree target");
      const firstTarget = manager.appendCustomEntry("test-branch", "first tree target");
      const reply = (context: TranscriptContext) => {
        if (!getCurrentTools(context.messages).some(({ name }) => name === SUBAGENT_TOOL)) {
          return fauxAssistantMessage("Old child completed");
        }
        const last = context.messages.at(-1);
        return last?.role === "toolResult" && last.toolCallId === "old-child"
          ? waitForDispatch(context)
          : fauxAssistantMessage("Done");
      };
      faux.setResponses([dispatch("old-child"), reply, reply, reply]);
      await session.prompt("Run the child before moving branches");
      assert.partialDeepStrictEqual(
        session.messages.find(
          (message) => message.role === "toolResult" && message.toolCallId === "wait",
        ),
        {
          role: "toolResult",
          toolCallId: "wait",
          isError: false,
          details: {
            runs: [{ status: "done", output: "Old child completed" }],
          },
        },
      );

      const first = session.navigateTree(firstTarget);
      let later: Promise<unknown> | undefined;
      try {
        assert.equal(await startedBeforeCompletion(shutdownEntered.promise, first), true);
        assert.equal(
          await completedThisTurn(first),
          false,
          "first tree is waiting for the child shutdown hook",
        );
        later =
          laterEvent === "tree navigation" ? session.navigateTree(secondTarget) : shutdown(session);
        assert.equal(
          await completedThisTurn(later),
          false,
          "later lifecycle event completed before the retired child closed",
        );
      } finally {
        releaseShutdown.resolve();
        await Promise.all([first, later]);
      }
    });

  it("aborts and closes a background child when the host footer throws on shutdown", {
    timeout: 30000,
  }, async (t) => {
    if (!parent) throw new Error("Expected an SDK parent session");
    const session = parent;
    const child = heldResponse("Child response");
    const respond = (context: TranscriptContext) =>
      getCurrentTools(context.messages).some(({ name }) => name === SUBAGENT_TOOL)
        ? fauxAssistantMessage("Parent response")
        : child.respond();
    faux.setResponses([dispatch("child"), respond, respond]);

    const abort = mock.method(sdk.AgentSession.prototype, "abort");
    const dispose = mock.method(sdk.AgentSession.prototype, "dispose");
    const turn = session.prompt("Launch a background child");
    let closing: Promise<unknown> | undefined;
    try {
      assert.equal(await startedBeforeCompletion(child.entered, turn), true);
      await t.waitFor(() => assert.equal(session.getLastAssistantText(), "Parent response"));
      assert.equal(session.isStreaming, true);
      const footerError = new Error("Failed to clear host footer");
      mock.method(
        session.extensionRunner.getUIContext(),
        "setStatus",
        () => {
          throw footerError;
        },
        { times: 1 },
      );
      closing = shutdown(session);
      child.release();
      releaseShutdown.resolve();
      await Promise.all([turn, closing]);
      const shutdownErrors = extensionErrors.splice(0);

      assert.equal(abort.mock.callCount(), 1);
      assert.notEqual(abort.mock.calls[0].this, session);
      assert.deepEqual(
        dispose.mock.calls.map((call) => call.this),
        [abort.mock.calls[0].this],
      );
      assert.deepEqual(shutdownErrors, [footerError.message]);
    } finally {
      child.release();
      releaseShutdown.resolve();
      try {
        await Promise.all([turn, closing]);
      } finally {
        abort.mock.restore();
        dispose.mock.restore();
      }
    }
  });

  it("waits for child cleanup when a tree arrives during shutdown", {
    timeout: 30000,
  }, async () => {
    if (!parent) throw new Error("Expected an SDK parent session");
    const session = parent;
    const target = manager.appendCustomEntry("test-branch", "tree target");
    const oldResponse = heldResponse("Old child response");
    const respond = (context: TranscriptContext) =>
      getCurrentTools(context.messages).some(({ name }) => name === SUBAGENT_TOOL)
        ? waitForDispatch(context)
        : oldResponse.respond();
    faux.setResponses([
      dispatch("old-child"),
      respond,
      respond,
      fauxAssistantMessage("Old parent response"),
    ]);

    const oldTurn = session.prompt("Run the old child");
    let closing: Promise<unknown> | undefined;
    let tree: Promise<unknown> | undefined;
    try {
      assert.equal(await startedBeforeCompletion(oldResponse.entered, oldTurn), true);
      assert.ok(footer?.includes("1 subagent"));
      closing = shutdown(session);
      assert.equal(footer, undefined);
      oldResponse.release();
      assert.equal(await startedBeforeCompletion(shutdownEntered.promise, closing), true);
      await oldTurn;

      tree = session.navigateTree(target);
      assert.equal(
        await completedThisTurn(tree),
        false,
        "tree completed before the child shutdown hook was released",
      );
    } finally {
      oldResponse.release();
      releaseShutdown.resolve();
      await Promise.all([oldTurn, closing, tree]);
    }
    assert.equal(footer, undefined);
  });

  it("keeps shutdown final when an earlier extension delays session_tree", {
    timeout: 30000,
  }, async () => {
    if (!parent) throw new Error("Expected an SDK parent session");
    const session = parent;
    const saved = spec({ id: "late-tree" });
    const target = manager.appendCustomEntry(SESSION_ENTRY_TYPE, saved);
    manager.appendCustomEntry("test-branch", "old leaf");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    beforeTree = async () => {
      entered.resolve();
      await release.promise;
    };

    const tree = session.navigateTree(target);
    try {
      assert.equal(await startedBeforeCompletion(entered.promise, tree), true);
      await shutdown(session);
    } finally {
      release.resolve();
      await tree;
    }

    const runner = session.extensionRunner;
    const list = runner.getToolDefinition(CONTROL_TOOL);
    const launch = runner.getToolDefinition(SUBAGENT_TOOL);
    if (!list || !launch) throw new Error("Expected subagent tools");
    const listed = await list.execute(
      "list",
      { action: "list" },
      undefined,
      undefined,
      runner.createToolContext("list", undefined),
    );
    assert.deepEqual(listed.content, [{ type: "text", text: "No subagent sessions." }]);
    assert.deepEqual(
      await launch.execute(
        "launch",
        { runs: [{ task: "run after shutdown" }] },
        undefined,
        undefined,
        runner.createToolContext("launch", undefined),
      ),
      {
        isError: true,
        content: [{ type: "text", text: "Subagent sessions were shut down." }],
        details: { runs: [] },
        structuredContent: {
          error: "SESSIONS_SHUT_DOWN",
          message: "Subagent sessions were shut down.",
        },
      },
    );
  });
});
