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
import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { CONTROL_TOOL, SUBAGENT_TOOL } from "../pi/names.ts";
import { launchedSessions } from "./fixtures/launch-receipt.ts";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const injected = {
  modelRuntime: undefined as ModelRuntime | undefined,
  children: [] as AgentSession[],
  compactions: [] as SessionCompactEvent[],
  beforeRead: undefined as (() => Promise<void>) | undefined,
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
  },
});
const { default: subagent } = await import("../index.ts");
let root: string;
let agentDir: string;
let parent: AgentSession | undefined;
let manager: SessionManager;
let faux: ReturnType<typeof fauxProvider>;

beforeEach(
  async () => {
    root = await mkdtemp(join(tmpdir(), "pi-subagent-registered-"));
    const cwd = join(root, "workspace");
    agentDir = join(root, "agent");
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    await writeFile(join(cwd, "input.txt"), "Offline fixture");
    process.env.PI_CODING_AGENT_DIR = agentDir;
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
  },
  { timeout: 30000 },
);

afterEach(
  async () => {
    try {
      await parent?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      parent?.dispose();
      parent = undefined;
      injected.modelRuntime = undefined;
      injected.children.length = 0;
      injected.compactions.length = 0;
      injected.beforeRead = undefined;
      if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalDir;
      await rm(root, { recursive: true, force: true });
    }
  },
  { timeout: 30000 },
);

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

it("rejects removed launch arguments through the SDK before opening a child", {
  timeout: 30000,
}, async () => {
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
    assert.equal(result.isError, true, text);
    assert.ok(text.includes(field));
  }
  assert.deepEqual(injected.children, []);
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
    assert.equal(
      await Promise.race([entered.promise.then(() => true), run.then(() => false)]),
      true,
    );
    await check(childSession());
  } finally {
    release.resolve();
    const result = await run;
    assert.equal((result.details as { runs: unknown[] }).runs.length, 1);
    assert.partialDeepStrictEqual(result.details, { runs: [{ status: "done" }] });
  }
}

it("reports context in peek during the first tool call", { timeout: 30000 }, async () => {
  faux.setResponses([readInput(), fauxAssistantMessage("Read complete")]);
  await duringFirstRead(async (child) => {
    const liveTokens = child.getContextUsage()?.tokens;
    assert.ok(liveTokens != null && liveTokens > 0);
    const peek = await call(CONTROL_TOOL, { action: "peek", sessions: [child.sessionId] });
    assert.match(contentText(peek.content), /read .*: running for/);
    assert.equal((peek.details as { runs: unknown[] }).runs.length, 1);
    assert.partialDeepStrictEqual(peek.details, {
      runs: [{ usage: { contextTokens: liveTokens } }],
    });
    assert.match(contentText(peek.content), /\bcontext \S+ tokens\b/);
  });
});

it("clears stale context after successful final auto-compaction", { timeout: 30000 }, async () => {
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
  assert.equal((first.details as { runs: unknown[] }).runs.length, 1);
  assert.partialDeepStrictEqual(first.details, {
    runs: [{ status: "done", output: "First answer" }],
  });
  assert.equal(injected.compactions.length, 0);

  faux.setResponses([
    fauxAssistantMessage("Final answer"),
    fauxAssistantMessage("Compacted history"),
  ]);
  const result = await dispatchAndWait("Large final request ".repeat(2500), child.sessionId);
  assert.equal(injected.compactions.length, 1);
  assert.ok(injected.compactions[0].compactionEntry.summary.includes("Compacted history"));
  assert.partialDeepStrictEqual(injected.compactions, [
    {
      reason: "threshold",
      willRetry: false,
      fromExtension: false,
    },
  ]);
  assert.equal(child.getContextUsage()?.tokens, null);
  assert.equal((result.details as { runs: unknown[] }).runs.length, 1);
  assert.partialDeepStrictEqual(result.details, {
    runs: [{ status: "done", output: "Final answer", usage: { contextTokens: 0 } }],
  });
});

function userInputs({ messages }: TranscriptContext) {
  return messages
    .filter((message) => message.role === "user")
    .map((message) => contentText(message.content));
}

it("retains hot no-session history and rejects the restored ID before opening a child", {
  timeout: 30000,
}, async () => {
  const otherBranch = manager.appendCustomEntry("test-branch", "Before the child exists");
  const firstTask = "Remember the original request";
  faux.setResponses([fauxAssistantMessage("First answer")]);
  const fresh = await dispatchAndWait(firstTask);
  const child = childSession();
  const id = child.sessionId;
  assert.equal(parentSession().sessionFile, undefined);
  assert.equal(child.sessionFile, undefined);
  assert.equal((fresh.details as { runs: unknown[] }).runs.length, 1);
  assert.partialDeepStrictEqual(fresh.details, {
    runs: [{ session: id, status: "done", output: "First answer" }],
  });

  const hotTask = "Use the earlier request and answer";
  const hotResponse = mock.fn((context: TranscriptContext) =>
    fauxAssistantMessage(
      contentText(context.messages.find((message) => message.role === "assistant")?.content ?? []),
    ),
  );
  faux.setResponses([hotResponse]);
  const hot = await dispatchAndWait(hotTask, id);
  assert.equal((hot.details as { runs: unknown[] }).runs.length, 1);
  assert.partialDeepStrictEqual(hot.details, {
    runs: [{ session: id, status: "done", output: "First answer" }],
  });
  assert.deepEqual(userInputs(hotResponse.mock.calls[0].arguments[0]), [firstTask, hotTask]);
  assert.deepEqual(injected.children, [child]);

  const savedBranch = manager.getLeafId();
  if (!savedBranch) throw new Error("Expected a branch containing the child record");
  await parentSession().navigateTree(otherBranch);
  assert.ok(!contentText((await call(CONTROL_TOOL, { action: "list" })).content).includes(id));
  await parentSession().navigateTree(savedBranch);
  assert.ok(contentText((await call(CONTROL_TOOL, { action: "list" })).content).includes(id));
  const peek = await call(CONTROL_TOOL, { action: "peek", sessions: [id] });
  assert.ok(
    contentText(peek.content).includes(
      "cannot continue: its history lived only in memory. Omit the session field to start a new session.",
    ),
  );

  const missingHistory = new RegExp(`Subagent session ${id}.*history lived only in memory`, "i");
  faux.setResponses([fauxAssistantMessage("A new child has no history")]);
  const refusedSingle = await dispatch("Continue on the restored branch", id);
  assert.equal(refusedSingle.content.length, 1);
  assert.match(contentText(refusedSingle.content), missingHistory);
  assert.match((refusedSingle.structuredContent as { message: string }).message, missingHistory);
  assert.partialDeepStrictEqual(refusedSingle, {
    isError: true,
    content: [{ type: "text" }],
    structuredContent: {
      error: "SESSION_UNAVAILABLE",
      session: id,
    },
  });
  assert.equal(injected.children.length, 1, "restored no-file ID must not open another child");

  const siblingResponse = mock.fn(() => fauxAssistantMessage("A valid sibling ran"));
  faux.setResponses([siblingResponse]);
  const refusedBatch = await call(SUBAGENT_TOOL, {
    runs: [
      { task: "Start a valid sibling", tools: ["read"] },
      { session: id, task: "Continue the restored session" },
    ],
  });
  assert.equal(refusedBatch.content.length, 1);
  assert.match(contentText(refusedBatch.content), missingHistory);
  assert.match((refusedBatch.structuredContent as { message: string }).message, missingHistory);
  assert.partialDeepStrictEqual(refusedBatch, {
    isError: true,
    content: [{ type: "text" }],
    structuredContent: {
      error: "SESSION_UNAVAILABLE",
      session: id,
    },
  });
  assert.equal(siblingResponse.mock.callCount(), 0, "a valid sibling must not spend a model call");
});

it("delivers steering once for a duplicate session ID", { timeout: 30000 }, async () => {
  const instruction = "Read the first line only";
  const nextResponse = mock.fn((_context: TranscriptContext) =>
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
  assert.equal(nextResponse.mock.callCount(), 1);
  assert.deepEqual(
    userInputs(nextResponse.mock.calls[0].arguments[0]).filter((text) => text === instruction),
    [instruction],
  );
});

it("returns first completion with compact live progress of unfinished runs for wait until='any'", {
  timeout: 30000,
}, async () => {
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
  assert.ok(slowId);
  assert.ok(fastId);
  assert.ok(dispatchId);

  try {
    await entered.promise;
    const first = await call(CONTROL_TOOL, {
      action: "wait",
      sessions: [slowId, fastId],
      until: "any",
    });
    const text = contentText(first.content);
    assert.ok(text.includes("wait (any)"));
    assert.ok(text.includes(`- fast (session ${fastId}, dispatchId ${dispatchId}) done`));
    assert.match(
      text,
      new RegExp(
        `- slow \\(session ${slowId}, dispatchId ${dispatchId}\\) running.*read .*\\(running for`,
      ),
    );
    assert.ok(text.includes(`[output ${fastId} ${dispatchId}]\nFast result`));
    assert.deepEqual(first.structuredContent, {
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
  assert.ok(
    contentText(second.content).includes(
      `- slow (session ${slowId}, dispatchId ${dispatchId}) done`,
    ),
  );
  assert.ok(contentText(second.content).includes(`[output ${slowId} ${dispatchId}]\nSlow result`));
});
