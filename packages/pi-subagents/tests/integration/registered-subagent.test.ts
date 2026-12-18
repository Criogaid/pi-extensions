/// <reference lib="es2024.promise" />

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRuntime,
  SessionCompactEvent,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import subagent from "../../src/index.js";
import { CONTROL_TOOL, SUBAGENT_TOOL } from "../../src/names.js";
import { launchedSessions } from "./fixtures/launch-receipt.js";

const injected = vi.hoisted(() => ({
  modelRuntime: undefined as ModelRuntime | undefined,
  children: [] as AgentSession[],
  compactions: [] as SessionCompactEvent[],
  beforeRead: undefined as (() => Promise<void>) | undefined,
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
              pi.on("tool_call", async (event) => {
                if (event.toolName === "read") await injected.beforeRead?.();
              });
              pi.on("session_compact", (event) => {
                injected.compactions.push(event);
              });
            },
          ],
        });
      }
    },
    createAgentSession: async (options: CreateAgentSessionOptions) => {
      const result = await sdk.createAgentSession({
        ...options,
        modelRuntime: injected.modelRuntime,
      });
      injected.children.push(result.session);
      return result;
    },
  };
});

const sdk = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
  "@earendil-works/pi-coding-agent",
);
let root: string;
let agentDir: string;
let parent: AgentSession | undefined;
let manager: SessionManager;
let faux: ReturnType<typeof fauxProvider>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-subagent-registered-"));
  const cwd = join(root, "workspace");
  agentDir = join(root, "agent");
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  await writeFile(join(cwd, "input.txt"), "Offline fixture");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      cacheWarming: "off",
      compaction: { enabled: false },
      retry: { enabled: false },
      steeringMode: "all",
    }),
  );
  faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 16_384, maxTokens: 1024 }] });
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "models-cache.json"),
    allowModelNetwork: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
  injected.modelRuntime = modelRuntime;

  const settingsManager = sdk.SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false },
  });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noThemes: true,
    extensionFactories: [subagent],
  });
  await resourceLoader.reload();
  manager = sdk.SessionManager.inMemory(cwd);
  ({ session: parent } = await sdk.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model: faux.getModel(),
    sessionManager: manager,
  }));
  await parent.bindExtensions({});
});

afterEach(async () => {
  try {
    await parent?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    parent?.dispose();
    parent = undefined;
    injected.modelRuntime = undefined;
    injected.children.length = 0;
    injected.compactions.length = 0;
    injected.beforeRead = undefined;
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

function parentSession() {
  if (!parent) throw new Error("Expected a bound parent session");
  return parent;
}

function childSession() {
  const child = injected.children[0];
  if (!child) throw new Error("Expected a real child session");
  return child;
}

function call(name: string, params: Record<string, unknown>) {
  const runner = parentSession().extensionRunner;
  const tool = runner.getToolDefinition(name);
  if (!tool) throw new Error(`Expected the registered ${name} tool`);
  return tool.execute(
    name,
    params,
    undefined,
    undefined,
    runner.createToolContext(name, undefined),
  );
}

function dispatch(task: string, session?: string) {
  return call(SUBAGENT_TOOL, { runs: [session ? { session, task } : { task, tools: ["read"] }] });
}

async function dispatchAndWait(task: string, session?: string) {
  const receipt = await dispatch(task, session);
  return call(CONTROL_TOOL, { action: "wait", sessions: launchedSessions(receipt) });
}

it("rejects removed launch arguments through the SDK before opening a child", async () => {
  const fields = { background: true, timeout: 1 };
  faux.setResponses([
    fauxAssistantMessage(
      Object.entries(fields).map(([field, value]) =>
        fauxToolCall(
          SUBAGENT_TOOL,
          { runs: [{ task: "Should never start" }], [field]: value },
          { id: field },
        ),
      ),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Both launches were rejected"),
  ]);
  const session = parentSession();
  await session.prompt("Try the removed launch arguments");
  for (const field of Object.keys(fields)) {
    const result = session.messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === field,
    );
    if (result?.role !== "toolResult") throw new Error(`Missing validation result for ${field}`);
    const text = contentText(result.content);
    expect(result.isError, text).toBe(true);
    expect(text).toContain(field);
  }
  expect(injected.children).toEqual([]);
});

function readInput() {
  return fauxAssistantMessage(fauxToolCall("read", { path: "input.txt" }), {
    stopReason: "toolUse",
  });
}

async function duringFirstRead(check: (child: AgentSession) => Promise<void>) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  injected.beforeRead = async () => {
    entered.resolve();
    await release.promise;
  };
  const run = dispatchAndWait("Read the fixture");
  try {
    expect(await Promise.race([entered.promise.then(() => true), run.then(() => false)])).toBe(
      true,
    );
    await check(childSession());
  } finally {
    release.resolve();
    const result = await run;
    expect(result.details).toMatchObject({ runs: [{ status: "done" }] });
  }
}

it("reports context in peek during the first tool call", async () => {
  faux.setResponses([readInput(), fauxAssistantMessage("Read complete")]);
  await duringFirstRead(async (child) => {
    const liveTokens = child.getContextUsage()?.tokens;
    expect(liveTokens).toBeGreaterThan(0);
    const peek = await call(CONTROL_TOOL, { action: "peek", sessions: [child.sessionId] });
    expect(contentText(peek.content)).toMatch(/read .*: running for/);
    expect(peek.details).toMatchObject({ runs: [{ usage: { contextTokens: liveTokens } }] });
    expect(contentText(peek.content)).toMatch(/\bcontext \S+ tokens\b/);
  });
});

it("clears stale context after successful final auto-compaction", async () => {
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      cacheWarming: "off",
      compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 256 },
      retry: { enabled: false },
    }),
  );
  faux.setResponses([fauxAssistantMessage("First answer")]);
  const first = await dispatchAndWait("Keep this earlier turn in history");
  const child = childSession();
  expect(first.details).toMatchObject({ runs: [{ status: "done", output: "First answer" }] });
  expect(injected.compactions).toHaveLength(0);

  faux.setResponses([
    fauxAssistantMessage("Final answer"),
    fauxAssistantMessage("Compacted history"),
  ]);
  const result = await dispatchAndWait("Large final request ".repeat(2500), child.sessionId);
  expect(injected.compactions).toMatchObject([
    {
      reason: "threshold",
      willRetry: false,
      fromExtension: false,
      compactionEntry: { summary: expect.stringContaining("Compacted history") },
    },
  ]);
  expect(child.getContextUsage()?.tokens).toBeNull();
  expect(result.details).toMatchObject({
    runs: [{ status: "done", output: "Final answer", usage: { contextTokens: 0 } }],
  });
});

function userInputs({ messages }: TranscriptContext) {
  return messages
    .filter((message) => message.role === "user")
    .map((message) => contentText(message.content));
}

it("retains hot no-session history and rejects the restored ID before opening a child", async () => {
  const otherBranch = manager.appendCustomEntry("test-branch", "Before the child exists");
  const firstTask = "Remember the original request";
  faux.setResponses([fauxAssistantMessage("First answer")]);
  const fresh = await dispatchAndWait(firstTask);
  const child = childSession();
  const id = child.sessionId;
  expect(parentSession().sessionFile).toBeUndefined();
  expect(child.sessionFile).toBeUndefined();
  expect(fresh.details).toMatchObject({
    runs: [{ session: id, status: "done", output: "First answer" }],
  });

  const hotTask = "Use the earlier request and answer";
  const hotResponse = vi.fn((context: TranscriptContext) =>
    fauxAssistantMessage(
      contentText(context.messages.find((message) => message.role === "assistant")?.content ?? []),
    ),
  );
  faux.setResponses([hotResponse]);
  const hot = await dispatchAndWait(hotTask, id);
  expect(hot.details).toMatchObject({
    runs: [{ session: id, status: "done", output: "First answer" }],
  });
  expect(userInputs(hotResponse.mock.calls[0][0])).toEqual([firstTask, hotTask]);
  expect(injected.children).toEqual([child]);

  const savedBranch = manager.getLeafId();
  if (!savedBranch) throw new Error("Expected a branch containing the child record");
  await parentSession().navigateTree(otherBranch);
  expect(contentText((await call(CONTROL_TOOL, { action: "list" })).content)).not.toContain(id);
  await parentSession().navigateTree(savedBranch);
  expect(contentText((await call(CONTROL_TOOL, { action: "list" })).content)).toContain(id);
  const peek = await call(CONTROL_TOOL, { action: "peek", sessions: [id] });
  expect(contentText(peek.content)).toContain(
    "cannot continue: its history lived only in memory. Omit the session field to start a new session.",
  );

  const missingHistory = new RegExp(`Subagent session ${id}.*history lived only in memory`, "i");
  faux.setResponses([fauxAssistantMessage("A new child has no history")]);
  const refusedSingle = await dispatch("Continue on the restored branch", id);
  expect.soft(refusedSingle).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringMatching(missingHistory) }],
    structuredContent: {
      error: "SESSION_UNAVAILABLE",
      session: id,
      message: expect.stringMatching(missingHistory),
    },
  });
  expect(injected.children, "restored no-file ID must not open another child").toHaveLength(1);

  const siblingResponse = vi.fn(() => fauxAssistantMessage("A valid sibling ran"));
  faux.setResponses([siblingResponse]);
  const refusedBatch = await call(SUBAGENT_TOOL, {
    runs: [
      { task: "Start a valid sibling", tools: ["read"] },
      { session: id, task: "Continue the restored session" },
    ],
  });
  expect.soft(refusedBatch).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringMatching(missingHistory) }],
    structuredContent: {
      error: "SESSION_UNAVAILABLE",
      session: id,
      message: expect.stringMatching(missingHistory),
    },
  });
  expect(siblingResponse, "a valid sibling must not spend a model call").not.toHaveBeenCalled();
});

it("delivers steering once for a duplicate session ID", async () => {
  const instruction = "Read the first line only";
  const nextResponse = vi.fn((_context: TranscriptContext) =>
    fauxAssistantMessage("Steered result"),
  );
  faux.setResponses([readInput(), nextResponse]);
  await duringFirstRead(async ({ sessionId }) => {
    await call(CONTROL_TOOL, {
      action: "steer",
      sessions: [sessionId, sessionId],
      message: instruction,
    });
  });
  expect(nextResponse).toHaveBeenCalledOnce();
  expect(userInputs(nextResponse.mock.calls[0][0]).filter((text) => text === instruction)).toEqual([
    instruction,
  ]);
});

it("returns first completion with compact live progress of unfinished runs for wait until='any'", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  injected.beforeRead = async () => {
    entered.resolve();
    await release.promise;
  };
  faux.setResponses([
    (context: TranscriptContext) => {
      const prompt = userInputs(context)[0] ?? "";
      if (prompt.includes("slow")) return readInput();
      return fauxAssistantMessage("Fast result");
    },
    (context: TranscriptContext) => {
      const prompt = userInputs(context)[0] ?? "";
      if (prompt.includes("slow")) return readInput();
      return fauxAssistantMessage("Fast result");
    },
    fauxAssistantMessage("Slow result"),
  ]);

  const launched = await call(SUBAGENT_TOOL, {
    runs: [
      { name: "slow", task: "Run the slow read", tools: ["read"] },
      { name: "fast", task: "Run the fast reply", tools: ["read"] },
    ],
  });
  const runs = (
    launched.details as { runs: { session: string; name: string; dispatchId?: string }[] }
  ).runs;
  const slowId = runs.find((run) => run.name === "slow")?.session;
  const fastId = runs.find((run) => run.name === "fast")?.session;
  const dispatchId = runs[0]?.dispatchId;
  expect(slowId).toBeTruthy();
  expect(fastId).toBeTruthy();
  expect(dispatchId).toBeTruthy();

  try {
    await entered.promise;
    const first = await call(CONTROL_TOOL, {
      action: "wait",
      sessions: [slowId, fastId],
      until: "any",
    });
    const text = contentText(first.content);
    expect(text).toContain("wait (any)");
    expect(text).toContain(`- fast (session ${fastId}, dispatchId ${dispatchId}) done`);
    expect(text).toMatch(
      new RegExp(
        `- slow \\(session ${slowId}, dispatchId ${dispatchId}\\) running.*read .*\\(running for`,
      ),
    );
    expect(text).toContain(`[output ${fastId} ${dispatchId}]\nFast result`);
    expect(first.structuredContent).toEqual({
      reason: "any",
      runs: [
        { dispatchId, session: slowId, name: "slow", status: "running" },
        { dispatchId, session: fastId, name: "fast", status: "done", output: "Fast result" },
      ],
    });
  } finally {
    release.resolve();
  }

  const second = await call(CONTROL_TOOL, { action: "wait", sessions: [slowId] });
  expect(contentText(second.content)).toContain(
    `- slow (session ${slowId}, dispatchId ${dispatchId}) done`,
  );
  expect(contentText(second.content)).toContain(`[output ${slowId} ${dispatchId}]\nSlow result`);
});
