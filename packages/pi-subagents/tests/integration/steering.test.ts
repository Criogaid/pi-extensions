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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Delivery } from "../../src/delivery.js";
import { isFinished, SubagentRegistry } from "../../src/runner.js";
import { host, spec } from "../fixtures.js";

const injected = vi.hoisted(() => {
  const state: {
    modelRuntime?: ModelRuntime;
    model?: Model<Api>;
    children: AgentSession[];
    input?: (text: string) => Promise<void>;
  } = { children: [] };
  return state;
});

// Only inject an offline model and an input hook; prompts, steering, and queues stay real.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...sdk,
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
  };
});

const sdk = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
  "@earendil-works/pi-coding-agent",
);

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
  let registry: SubagentRegistry;
  let delivery: Delivery;
  let faux: ReturnType<typeof fauxProvider>;
  let response: ReturnType<typeof gate>;
  let input: ReturnType<typeof gate>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-subagent-steering-test-"));
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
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
  });

  afterEach(async () => {
    response.release();
    input.release();
    try {
      await registry.replaceBranch();
    } finally {
      injected.input = undefined;
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["stop", "finish"] as const)(
    "drops late steering after %s before the session can continue",
    async (end) => {
      const respond = vi.fn(async (_context: TranscriptContext) => {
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
      await vi.waitFor(() => expect(respond).toHaveBeenCalled());
      const session = injected.children[0];
      const steering = Promise.allSettled([registry.steer([id], "late instruction")]);
      await vi.waitFor(() => expect(inputStarted).toBe(true));
      if (end === "stop") active.controller.abort();
      response.release();
      await session.waitForIdle();
      await vi.waitFor(() => expect(isFinished(active.run)).toBe(true));
      const heldUntilClean = registry.activeRun(id) === active;
      input.release();
      await steering;
      expect((await result).finished[0]).toBe(active.run);
      expect(session.getSteeringMessages()).toEqual([]);
      expect(heldUntilClean).toBe(true);

      const continuedInputs: string[] = [];
      const firstMessages = respond.mock.calls[0][0].messages;
      expect(getCurrentSystemPrompt(firstMessages)).toContain("Inspect only");
      expect(getCurrentTools(firstMessages).map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["grep", "read"]),
      );
      faux.setResponses([
        (context) => {
          expect(getCurrentSystemPrompt(context.messages)).toBe(
            getCurrentSystemPrompt(firstMessages),
          );
          expect(getCurrentTools(context.messages)).toEqual(getCurrentTools(firstMessages));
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
      expect(finished).toMatchObject([{ status: "done" }]);
      expect(injected.children).toEqual([session]);
      expect(continuedInputs).toContain("second task");
      expect(continuedInputs).not.toContain("late instruction");
    },
  );
});
