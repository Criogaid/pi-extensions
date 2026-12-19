import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Api,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { Delivery } from "../pi/delivery.ts";
import { host, spec } from "../fixtures.testing.ts";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const injected: {
  modelRuntime?: ModelRuntime;
  model?: Model<Api>;
  children: AgentSession[];
  input?: (text: string) => Promise<void>;
} = { children: [] };

// Only inject an offline model and an input hook; prompts, steering, and queues stay real.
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
              pi.on("input", async (event) => {
                await injected.input?.(event.text);
                return { action: "continue" };
              });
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
const { isFinished } = await import("../pi/run.ts");
const { SubagentRegistry } = await import("../pi/runner.ts");

function gate() {
  // The executor assigns release before the returned gate can be used.
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("steering with real SDK input hooks", () => {
  let root: string;
  let registry: InstanceType<typeof SubagentRegistry>;
  let delivery: Delivery;
  let faux: ReturnType<typeof fauxProvider>;
  let response: ReturnType<typeof gate>;
  let input: ReturnType<typeof gate>;

  beforeEach(
    async () => {
      root = await mkdtemp(join(tmpdir(), "pi-subagent-steering-test-"));
      const agentDir = join(root, "agent");
      await mkdir(agentDir);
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
      const runtime = await sdk.ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "models-cache.json"),
        allowModelNetwork: false,
      });
      runtime.registerNativeProvider(faux.provider);
      await runtime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
      injected.modelRuntime = runtime;
      injected.model = faux.getModel();
      injected.children = [];
      delivery = new Delivery(() => {});
      registry = new SubagentRegistry(
        () => {},
        () => {},
        delivery,
      );
      response = gate();
      input = gate();
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      response.release();
      input.release();
      try {
        await registry.replaceBranch();
      } finally {
        injected.input = undefined;
        if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = originalDir;
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 30000 },
  );

  for (const end of ["stop", "finish"] as const)
    it(`drops late steering after ${end} before the session can continue`, {
      timeout: 30000,
    }, async (t) => {
      const respond = mock.fn(async (_context: TranscriptContext) => {
        await response.promise;
        return fauxAssistantMessage("First result");
      });
      faux.setResponses([respond]);
      let inputStarted = false;
      injected.input = async (text) => {
        if (text !== "late instruction") return;
        inputStarted = true;
        await input.promise;
      };
      const id = registry.create(
        spec({ cwd: root, model: undefined, role: "Inspect only", tools: ["grep", "read"] }),
      );
      const dispatchHost = host({ cwd: root });
      const active = registry.start(dispatchHost, id, "first task");
      const result = delivery.awaitRuns([active]);
      await t.waitFor(() => assert.ok(respond.mock.callCount() > 0));
      const session = injected.children[0];
      const steering = Promise.allSettled([registry.steer([id], "late instruction")]);
      await t.waitFor(() => assert.equal(inputStarted, true));
      if (end === "stop") active.controller.abort();
      response.release();
      await session.waitForIdle();
      await t.waitFor(() => assert.equal(isFinished(active.run), true));
      const heldUntilClean = registry.activeRun(id) === active;
      input.release();
      await steering;
      assert.equal((await result).finished[0], active.run);
      assert.deepEqual(session.getSteeringMessages(), []);
      assert.equal(heldUntilClean, true);

      const continuedInputs: string[] = [];
      const firstMessages = respond.mock.calls[0].arguments[0].messages;
      assert.ok(getCurrentSystemPrompt(firstMessages).includes("Inspect only"));
      const names = getCurrentTools(firstMessages).map((tool) => tool.name);
      assert.ok(names.includes("grep"));
      assert.ok(names.includes("read"));
      faux.setResponses([
        (context) => {
          assert.equal(
            getCurrentSystemPrompt(context.messages),
            getCurrentSystemPrompt(firstMessages),
          );
          assert.deepEqual(getCurrentTools(context.messages), getCurrentTools(firstMessages));
          continuedInputs.push(
            ...context.messages
              .filter((message) => message.role === "user")
              .map((message) => contentText(message.content)),
          );
          return fauxAssistantMessage("Second result");
        },
      ]);
      registry.checkContinuable(dispatchHost, id);
      const continued = registry.start(dispatchHost, id, "second task");
      const { finished } = await delivery.awaitRuns([continued]);
      assert.equal(finished.length, 1);
      assert.partialDeepStrictEqual(finished, [{ status: "done" }]);
      assert.deepEqual(injected.children, [session]);
      assert.ok(continuedInputs.includes("second task"));
      assert.ok(!continuedInputs.includes("late instruction"));
    });
});
