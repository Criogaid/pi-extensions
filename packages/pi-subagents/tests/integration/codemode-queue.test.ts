import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Api,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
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

const injected = vi.hoisted(() => {
  const state: { modelRuntime?: ModelRuntime; model?: Model<Api>; children: AgentSession[] } = {
    children: [],
  };
  return state;
});

// Only inject the offline model; the SDK, extension, validation, and workers stay real.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...sdk,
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
  // The executor assigns release before the gate can be used.
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const CHILD_TIMEOUT_MS = 500;
const SCRIPT_HANG_GUARD_MS = 20000;

describe("codemode queue through the parent session", () => {
  let root: string;
  let parent: AgentSession | undefined;
  let childReady: ReturnType<typeof gate>;
  let releaseParent: ReturnType<typeof gate>;

  beforeEach(async () => {
    vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
    root = await mkdtemp(join(tmpdir(), "pi-subagent-codemode-test-"));
    injected.children = [];
    childReady = gate();
    releaseParent = gate();
  });

  afterEach(async () => {
    childReady.release();
    releaseParent.release();
    try {
      if (parent) {
        await parent.abort();
        await parent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        parent.dispose();
        parent = undefined;
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "times out waiting for the only worker while the parent holds it after list",
      action: "list",
      childDeadlineMs: CHILD_TIMEOUT_MS,
      isError: true,
      resultText: `Execution timed out after ${CHILD_TIMEOUT_MS} ms while waiting for a free codemode worker`,
    },
    {
      name: "runs the waiting subagent script after peek once the parent releases the only worker",
      action: "peek",
      childDeadlineMs: SCRIPT_HANG_GUARD_MS,
      isError: false,
      resultText: /^42$/m,
    },
  ])("$name", async ({ action, childDeadlineMs, isError, resultText }) => {
    const { default: subagent } = await import("../../src/index.js");
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    await Promise.all([mkdir(agentDir), mkdir(cwd)]);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    sdk.initTheme("dark", false);
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        cacheWarming: { mode: "off" },
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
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
    let dispatched = false;
    let scripted = false;
    let childIssued = false;
    const events: string[] = [];
    const marker = { path: "parent-bash-finished.txt", content: "released" };
    async function respond(context: TranscriptContext) {
      const tools = getCurrentTools(context.messages).map((tool) => tool.name);
      if (tools.includes("subagent")) {
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            fauxToolCall(
              "subagent",
              {
                runs: [{ task: "Run the short script", tools: ["codemode", "read"] }],
              },
              { id: "dispatch" },
            ),
            { stopReason: "toolUse" },
          );
        }
        if (!scripted) {
          scripted = true;
          return fauxAssistantMessage(
            fauxToolCall(
              "codemode",
              {
                code: `// @options: {"timeout_ms": ${SCRIPT_HANG_GUARD_MS}}
text(await tools.subagent_control({action: "${action}"}));
await tools.bash({command: "echo parent-bash"});
await tools.write(${JSON.stringify(marker)});`,
              },
              { id: "parent-script" },
            ),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("Parent finished");
      }
      if (!childIssued) {
        childIssued = true;
        await childReady.promise;
        injected.children[0].subscribe((event) => {
          if (event.type === "tool_execution_start" && event.toolCallId === "child-script") {
            events.push("child-started");
            if (!isError) releaseParent.release();
          }
          if (event.type === "tool_execution_end" && event.toolCallId === "child-script") {
            events.push("child-finished");
            if (isError) releaseParent.release();
          }
        });
        return fauxAssistantMessage(
          fauxToolCall(
            "codemode",
            {
              code: `// @options: {"timeout_ms": ${childDeadlineMs}}
const marker = await tools.read({path: ${JSON.stringify(marker.path)}});
if (marker !== ${JSON.stringify(marker.content)}) throw new Error("Child script ran before the parent set the release marker");
return 42;`,
            },
            { id: "child-script" },
          ),
          { stopReason: "toolUse" },
        );
      }
      const last = context.messages.at(-1);
      return fauxAssistantMessage(
        last?.role === "toolResult" ? contentText(last.content) : "Child finished",
      );
    }
    faux.setResponses(Array.from({ length: 30 }, () => respond));
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const loader = new sdk.DefaultResourceLoader({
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
        (pi) => {
          pi.on("tool_execution_start", async (event) => {
            if (event.toolName !== "bash") return;
            events.push("parent-holding");
            childReady.release();
            await releaseParent.promise;
          });
          pi.on("tool_execution_end", (event) => {
            if (event.toolName === "bash") events.push("parent-bash-ended");
          });
        },
      ],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session: parent } = await sdk.createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader: loader,
      modelRuntime: runtime,
      model: faux.getModel(),
      sessionManager: sdk.SessionManager.create(cwd, join(root, "sessions")),
      tools: ["subagent", "subagent_control", "codemode", "bash", "write"],
    }));
    await parent.bindExtensions({});
    await parent.prompt("Start a background script, check its status, and do some shell work");
    await vi.waitFor(
      () => {
        expect(
          injected.children[0]?.messages.some(
            (message) => message.role === "toolResult" && message.toolCallId === "child-script",
          ),
        ).toBe(true);
      },
      { timeout: SCRIPT_HANG_GUARD_MS },
    );
    await injected.children[0].waitForIdle();
    await parent.waitForIdle();
    const childResult = injected.children[0].messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === "child-script",
    );
    expect(events).toEqual(
      isError
        ? ["parent-holding", "child-started", "child-finished", "parent-bash-ended"]
        : ["parent-holding", "child-started", "parent-bash-ended", "child-finished"],
    );
    expect(
      parent.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === "dispatch",
      ),
    ).toMatchObject({ isError: false });
    expect(
      parent.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === "parent-script",
      ),
    ).toMatchObject({
      isError: false,
      nestedCalls: {
        calls: [
          expect.objectContaining({ name: "subagent_control", status: "ok" }),
          expect.objectContaining({ name: "bash", status: "ok" }),
          expect.objectContaining({ name: "write", status: "ok" }),
        ],
        complete: true,
      },
    });
    if (childResult?.role !== "toolResult") throw new Error("Missing child result");
    const output = contentText(childResult.content);
    expect(childResult, output).toMatchObject({ isError });
    expect(output).toMatch(resultText);
  });
});
