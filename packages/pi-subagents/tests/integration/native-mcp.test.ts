import { access, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  ExtensionAPI,
  ExtensionFactory,
  ModelRuntime,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagent from "../../src/index.js";
import type { NewRun } from "../../src/spec.js";
import { usage } from "../fixtures.js";
import { launchedSessions } from "./fixtures/launch-receipt.js";

const injected = vi.hoisted(() => {
  const state: {
    modelRuntime?: ModelRuntime;
    model?: Model<Api>;
    children: AgentSession[];
    beforeReturn?: () => Promise<void>;
  } = { children: [] };
  return state;
});

// Only inject the offline model; session creation, extensions, tools, and transports stay real.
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
      await injected.beforeReturn?.();
      return result;
    },
  };
});

const sdk = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
  "@earendil-works/pi-coding-agent",
);
const SERVER_NAMES = ["alpha", "beta", "gamma"];
const SERVER_READY_TIMEOUT_MS = 10000;
const FAUX_RESPONSE_BUDGET = 50;
const BLOCK_REASON = "Blocked by the parent permission hook";

function gate() {
  // The executor assigns release before the returned gate can be used.
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

interface ServerEvent {
  event: string;
  server: string;
  pid: number;
  tool?: string;
}

interface Dispatch {
  id: string;
  run: NewRun;
  tool: string;
  gate?: ReturnType<typeof gate>;
  issued: boolean;
}

describe("native MCP through the parent session", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  let logPath: string;
  let modelRuntime: ModelRuntime;
  let faux: ReturnType<typeof fauxProvider>;
  let dispatch: Dispatch | undefined;
  const parents: AgentSession[] = [];
  const closed = new Set<AgentSession>();
  const calls: Array<Pick<ToolCallEvent, "toolName" | "toolCallId" | "parentToolCallId">> = [];
  const errors: string[] = [];

  const pendingGates: Array<ReturnType<typeof gate>> = [];
  async function serverEvents(): Promise<ServerEvent[]> {
    const text = await readFile(logPath, "utf8");
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const value: unknown = JSON.parse(line);
        if (
          !object(value) ||
          typeof value.event !== "string" ||
          typeof value.server !== "string" ||
          typeof value.pid !== "number"
        ) {
          throw new Error("Invalid MCP server event");
        }
        if (value.tool !== undefined && typeof value.tool !== "string")
          throw new Error("Invalid MCP tool name");
        return { event: value.event, server: value.server, pid: value.pid, tool: value.tool };
      });
  }

  async function respond(context: TranscriptContext) {
    if (!dispatch) throw new Error("No dispatch planned");
    const tools = getCurrentTools(context.messages).map((tool) => tool.name);
    if (tools.includes("subagent")) {
      if (!dispatch.issued) {
        dispatch.issued = true;
        return fauxAssistantMessage(
          fauxToolCall("subagent", { runs: [dispatch.run] }, { id: dispatch.id }),
          {
            stopReason: "toolUse",
          },
        );
      }
      const last = context.messages.at(-1);
      if (last?.role === "toolResult" && last.toolCallId === dispatch.id && !last.isError) {
        return dispatch.gate
          ? fauxAssistantMessage("Parent finished dispatching")
          : waitForLaunch(last, `${dispatch.id}-wait`);
      }
      return fauxAssistantMessage("Parent acknowledged the result");
    }
    expect(tools).not.toContain("subagent");
    expect(tools).not.toContain("subagent_control");
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") {
      return fauxAssistantMessage(
        `${last.isError ? "Tool error: " : ""}${contentText(last.content)}`,
      );
    }
    const namespace = dispatch.tool.slice(0, dispatch.tool.lastIndexOf("__"));
    expect(tools.filter((name) => name.startsWith("mcp__")).sort()).toEqual([
      `${namespace}__ping`,
      `${namespace}__write`,
    ]);
    await dispatch.gate?.promise;
    return fauxAssistantMessage(fauxToolCall(dispatch.tool, {}), { stopReason: "toolUse" });
  }

  async function openParent(
    file?: string,
    codemode = true,
    waitReady = true,
    extra?: ExtensionFactory,
  ): Promise<AgentSession> {
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const probe: ExtensionFactory = (pi) => {
      pi.on("tool_call", (event) => {
        calls.push({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          parentToolCallId: event.parentToolCallId,
        });
        if (event.toolName === "mcp__alpha__write") return { block: true, reason: BLOCK_REASON };
      });
    };
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      disabledBuiltinExtensions: codemode ? [] : ["codemode"],
      extensionFactories: [
        {
          name: "codemode",
          factory: sdk.createCodemodeExtension(),
          builtin: true,
          replaceable: true,
        },
        {
          name: "tool-search",
          factory: sdk.createToolSearchExtension(),
          builtin: true,
          replaceable: true,
        },
        { name: "mcp", factory: sdk.createMcpExtension(), builtin: true, replaceable: true },
        subagent,
        probe,
        ...(extra ? [extra] : []),
      ],
    });
    await resourceLoader.reload();
    expect(resourceLoader.getExtensions().errors).toEqual([]);
    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel(),
      sessionManager: file
        ? sdk.SessionManager.open(file)
        : sdk.SessionManager.create(cwd, join(root, "sessions")),
      tools: [
        "subagent",
        "subagent_control",
        "tool_search",
        ...(codemode ? ["codemode"] : []),
        "mcp__*",
      ],
    });
    parents.push(session);
    session.extensionRunner.onError((error) => errors.push(error.error));
    await session.bindExtensions({});
    if (waitReady) {
      await vi.waitFor(
        () => {
          expect(session.getCallableToolNames()).toEqual(
            expect.arrayContaining(
              SERVER_NAMES.flatMap((name) => [`mcp__${name}__ping`, `mcp__${name}__write`]),
            ),
          );
        },
        { timeout: SERVER_READY_TIMEOUT_MS },
      );
    }
    return session;
  }

  async function closeParent(parent: AgentSession) {
    if (closed.has(parent)) return;
    try {
      await parent.abort();
      await parent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      parent.dispose();
      closed.add(parent);
    }
  }

  function plan(
    id: string,
    tool: string,
    options: { session?: string; gate?: ReturnType<typeof gate> } = {},
  ) {
    const namespace = tool.slice(0, tool.lastIndexOf("__"));
    dispatch = {
      id,
      tool,
      issued: false,
      gate: options.gate,
      run: options.session
        ? { task: id, session: options.session }
        : { task: id, tools: [`${namespace}__*`] },
    };
  }

  function childId(parent: AgentSession): string {
    const entry = parent.sessionManager
      .getBranch()
      .filter((item) => item.type === "custom" && item.customType === "pi-subagent-session")
      .at(-1);
    if (entry?.type !== "custom" || !object(entry.data) || typeof entry.data.id !== "string") {
      throw new Error("No persisted subagent session");
    }
    return entry.data.id;
  }

  function result(parent: AgentSession, id: string) {
    const message = parent.messages.find(
      (item) => item.role === "toolResult" && item.toolCallId === id,
    );
    if (message?.role !== "toolResult") throw new Error(`No result for ${id}`);
    return message;
  }

  function waitForLaunch(receipt: Parameters<typeof launchedSessions>[0], id: string) {
    return fauxAssistantMessage(
      fauxToolCall(
        "subagent_control",
        { action: "wait", sessions: launchedSessions(receipt) },
        { id },
      ),
      { stopReason: "toolUse" },
    );
  }

  beforeEach(async () => {
    parents.length = 0;
    closed.clear();
    calls.length = 0;
    errors.length = 0;
    injected.children.length = 0;
    injected.beforeReturn = undefined;
    pendingGates.length = 0;
    dispatch = undefined;
    root = await mkdtemp(join(tmpdir(), "pi-subagent-mcp-test-"));
    agentDir = join(root, "agent");
    cwd = join(root, "workspace");
    logPath = join(root, "servers.jsonl");
    await Promise.all([mkdir(agentDir), mkdir(cwd), writeFile(logPath, "")]);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    sdk.initTheme("dark", false);
    const serverPath = fileURLToPath(new URL("./mcp-server.ts", import.meta.url));
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: Object.fromEntries(
          SERVER_NAMES.map((name, index) => [
            name,
            {
              command: process.execPath,
              args: [serverPath, name, logPath],
              exposure: ["deferred", "codemode", "direct"][index],
            },
          ]),
        ),
      }),
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        cacheWarming: { mode: "off" },
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );
    faux = fauxProvider({ models: [{ id: "faux-1" }] });
    modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
    injected.modelRuntime = modelRuntime;
    injected.model = faux.getModel();
    faux.setResponses(Array.from({ length: FAUX_RESPONSE_BUDGET }, () => respond));
  });

  afterEach(async () => {
    dispatch?.gate?.release();
    for (const pending of pendingGates) pending.release();
    try {
      for (const parent of parents) await closeParent(parent);
      await vi.waitFor(
        async () => {
          const events = await serverEvents();
          const starts = events
            .filter((event) => event.event === "start")
            .map((event) => event.pid)
            .sort();
          const ends = events
            .filter((event) => event.event === "end")
            .map((event) => event.pid)
            .sort();
          expect(ends).toEqual(starts);
        },
        { timeout: SERVER_READY_TIMEOUT_MS },
      );
      expect(errors).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a continuation after setup is stopped and the target project's trust is revoked", async () => {
    const target = join(root, "other-workspace");
    await mkdir(join(target, ".pi", "extensions"), { recursive: true });
    await writeFile(
      join(target, ".pi", "extensions", "local.ts"),
      "export default function () {}\n",
    );
    const trust = new sdk.ProjectTrustStore(agentDir);
    trust.set(target, true);
    const opening = gate();
    pendingGates.push(opening);
    injected.beforeReturn = () => opening.promise;
    const parent = await openParent();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(
          "subagent",
          { runs: [{ task: "open target", cwd: target, tools: [] }] },
          { id: "launch" },
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Started"),
    ]);
    const turn = parent.prompt("Start a background agent in the target project");
    let id: string;
    try {
      await vi.waitFor(
        () => {
          expect(injected.children).toHaveLength(1);
          expect(parent.getLastAssistantText()).toBe("Started");
        },
        { timeout: SERVER_READY_TIMEOUT_MS },
      );
      expect(parent.isStreaming).toBe(true);
      [id] = launchedSessions(result(parent, "launch"));
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall(
            "subagent_control",
            { action: "stop", sessions: [id] },
            { id: "stop-setup" },
          ),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Stopped"),
      ]);
      await parent.steer("Stop the background agent during setup");
      await vi.waitFor(
        () => expect(calls.some((call) => call.toolCallId === "stop-setup")).toBe(true),
        {
          timeout: SERVER_READY_TIMEOUT_MS,
        },
      );
    } finally {
      opening.release();
      await turn;
    }
    expect(result(parent, "stop-setup")).toMatchObject({
      isError: false,
      details: { runs: [{ status: "aborted" }] },
    });
    trust.set(target, false);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(
          "subagent",
          { runs: [{ session: id, task: "continue target" }] },
          { id: "resume-untrusted" },
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Continuation result"),
    ]);
    await parent.prompt("Continue the saved agent");
    expect(result(parent, "resume-untrusted").isError).toBe(true);
    expect(injected.children[0].messages.some((message) => message.role === "user")).toBe(false);
  });

  it("counts concurrent MCP usage once when a codemode script launches and waits for a child", async () => {
    const finish = gate();
    pendingGates.push(finish);
    const parent = await openParent(undefined, true, true, (pi) => {
      pi.registerTool({
        name: "mcp__cost__ping",
        label: "Costed MCP tool",
        description: "Return a result with model usage.",
        parameters: Type.Object({}),
        execute: async () => {
          await finish.promise;
          return {
            content: [{ type: "text", text: "Costed result" }],
            details: {},
            usage: usage(),
          };
        },
      });
    });
    let parentIssued = false;
    faux.setResponses(
      Array.from({ length: FAUX_RESPONSE_BUDGET }, () => (context: TranscriptContext) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        if (tools.includes("subagent")) {
          if (parentIssued) return fauxAssistantMessage("Parent finished");
          parentIssued = true;
          return fauxAssistantMessage(
            fauxToolCall(
              "codemode",
              {
                code: `const receipt = await tools.subagent({ runs: [{ task: "use costed tool", tools: ["mcp__cost__ping"] }] });
if (typeof receipt?.dispatchId !== "string" || !receipt.dispatchId) throw new Error("Missing dispatchId in launch receipt");
const session = receipt.sessions?.[0];
if (!session) throw new Error("No session in launch receipt");
return await tools.subagent_control({ action: "wait", sessions: [session] });`,
              },
              { id: "accounting-script" },
            ),
            { stopReason: "toolUse" },
          );
        }
        if (context.messages.at(-1)?.role === "toolResult")
          return fauxAssistantMessage("Child finished");
        return fauxAssistantMessage(
          [fauxToolCall("mcp__cost__ping", {}), fauxToolCall("mcp__cost__ping", {})],
          {
            stopReason: "toolUse",
          },
        );
      }),
    );
    const pending = parent.prompt("Launch and wait for a child in codemode");
    try {
      await vi.waitFor(
        () => {
          expect(calls.filter((call) => call.toolName === "mcp__cost__ping")).toHaveLength(2);
          expect(calls).toContainEqual(
            expect.objectContaining({
              toolName: "subagent_control",
              parentToolCallId: "accounting-script",
            }),
          );
        },
        { timeout: SERVER_READY_TIMEOUT_MS },
      );
    } finally {
      finish.release();
      await pending;
    }
    const script = result(parent, "accounting-script");
    expect(script.isError, contentText(script.content)).toBe(false);
    expect(contentText(script.content)).toContain("Child finished");
    const modelTokens = injected.children[0].messages.reduce(
      (total, message) => total + (message.role === "assistant" ? message.usage.totalTokens : 0),
      0,
    );
    expect(script.usage?.totalTokens).toBe(modelTokens + usage(2).totalTokens);
    expect(script.usage?.cost.total).toBe(usage(2).cost.total);
  });

  it("preserves usage for forwarded calls with the same nested ID across a control wait timeout", async () => {
    const tool = "mcp__cost__probe";
    const tokens = { A: 11, B: 29, ordinary: 7 };
    const firstStarted = gate();
    const timedWaitReturned = gate();
    const finish = gate();
    pendingGates.push(firstStarted, timedWaitReturned, finish);
    const events: string[] = [];
    const parentUsage: Array<{ parentId: string | undefined; tokens: number | undefined }> = [];
    const parent = await openParent(undefined, true, true, (pi) => {
      pi.registerTool({
        name: tool,
        label: "Costed tool",
        description: "Return a tagged result with usage.",
        parameters: Type.Object({
          label: Type.Union([Type.Literal("A"), Type.Literal("B"), Type.Literal("ordinary")]),
        }),
        execute: async (_id, { label }) => {
          if (label !== "ordinary") {
            events.push(`${label} started`);
            if (label === "A") firstStarted.release();
            await finish.promise;
          }
          return {
            content: [{ type: "text", text: label }],
            details: {},
            usage: { ...usage(0), input: tokens[label], totalTokens: tokens[label] },
          };
        },
      });
      // Hold the SDK's launch result until A has entered the nested call recorder.
      pi.on("tool_result", async (event) => {
        if (event.toolCallId === "dispatch" && !event.isError) await firstStarted.promise;
      });
      pi.on("tool_execution_end", (event) => {
        if (event.toolName === tool) {
          parentUsage.push({
            parentId: event.parentToolCallId,
            tokens: event.result.usage?.totalTokens,
          });
        }
      });
    });
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
      fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
    let sessions: string[];
    faux.setResponses(
      Array.from(
        { length: FAUX_RESPONSE_BUDGET },
        () =>
          async ({ messages }: TranscriptContext) => {
            const last = messages.at(-1);
            if (!getCurrentTools(messages).some(({ name }) => name === "subagent")) {
              if (last?.role === "toolResult") return fauxAssistantMessage("Child finished");
              const label = last?.role === "user" ? contentText(last.content) : undefined;
              if (label !== "A" && label !== "B")
                throw new Error(`Unexpected child task: ${label}`);
              if (label === "B") await timedWaitReturned.promise;
              return call(tool, { label }, `child-${label}`);
            }

            switch (last?.role === "toolResult" ? last.toolCallId : undefined) {
              case undefined:
                return call(
                  "subagent",
                  { runs: ["A", "B"].map((task) => ({ task, tools: [tool] })) },
                  "dispatch",
                );
              case "dispatch":
                if (last?.role !== "toolResult") throw new Error("Missing launch receipt");
                sessions = launchedSessions(last);
                events.push("dispatch returned");
                return call(
                  "subagent_control",
                  { action: "wait", sessions, timeout: 1 },
                  "timed-wait",
                );
              case "timed-wait":
                events.push("timed wait returned");
                timedWaitReturned.release();
                return call("subagent_control", { action: "wait", sessions }, "wait");
              case "wait":
                return call("subagent_control", { action: "wait", sessions }, "repeat-wait");
              case "repeat-wait":
                return call(
                  "codemode",
                  { code: `return await tools.${tool}({label: "ordinary"});` },
                  "ordinary",
                );
              default:
                return fauxAssistantMessage("Parent finished");
            }
          },
      ),
    );

    const pending = parent.prompt("Dispatch A and B and collect their usage");
    try {
      await vi.waitFor(() => expect(events).toContain("B started"), {
        timeout: SERVER_READY_TIMEOUT_MS,
      });
      expect(events).toEqual([
        "A started",
        "dispatch returned",
        "timed wait returned",
        "B started",
      ]);
      expect(parentUsage).toEqual([]);
      expect(result(parent, "dispatch")).toMatchObject({
        isError: false,
        details: { runs: [{ task: "A" }, { task: "B" }] },
        nestedCalls: {
          calls: [{ name: tool, arguments: { label: "A" }, status: "unfinished" }],
          complete: false,
        },
      });
      expect(result(parent, "dispatch").usage).toBeUndefined();
      const timedWait = result(parent, "timed-wait");
      expect(timedWait).toMatchObject({
        isError: false,
        details: { runs: [] },
        usage: { totalTokens: 0 },
      });
      expect(contentText(timedWait.content)).toContain("Waited 1s; 2 run(s) are still running");
    } finally {
      firstStarted.release();
      timedWaitReturned.release();
      finish.release();
      await pending;
    }

    const forwarded = calls.filter(
      (call) => call.toolName === tool && call.parentToolCallId === "dispatch",
    );
    expect(forwarded).toHaveLength(2);
    expect(forwarded[0].toolCallId).toBe(forwarded[1].toolCallId);
    const childResults = ["A", "B"].map((label) => {
      const id = `child-${label}`;
      const child = injected.children.find((session) =>
        session.messages.some((entry) => entry.role === "toolResult" && entry.toolCallId === id),
      );
      if (!child) throw new Error(`Missing child session for ${label}`);
      const message = result(child, id);
      expect(message.isError).toBe(false);
      expect(contentText(message.content)).toBe(label);
      return message;
    });
    const modelTokens = injected.children.reduce(
      (total, child) =>
        total +
        child.messages.reduce(
          (sum, message) => sum + (message.role === "assistant" ? message.usage.totalTokens : 0),
          0,
        ),
      0,
    );
    const wait = result(parent, "wait");
    const finishedRuns = { runs: [{ status: "done" }, { status: "done" }] };
    expect(wait).toMatchObject({ isError: false, details: finishedRuns });
    expect(result(parent, "repeat-wait")).toMatchObject({
      isError: false,
      details: finishedRuns,
      usage: { totalTokens: 0 },
    });
    expect(result(parent, "ordinary")).toMatchObject({
      isError: false,
      usage: { totalTokens: tokens.ordinary },
      nestedCalls: { calls: [{ name: tool, status: "ok" }], complete: true },
    });
    expect(parentUsage).toEqual([
      { parentId: "dispatch", tokens: 0 },
      { parentId: "dispatch", tokens: 0 },
      { parentId: "ordinary", tokens: tokens.ordinary },
    ]);
    expect
      .soft(wait.usage && wait.usage.totalTokens - modelTokens, "forwarded tokens claimed by wait")
      .toBe(tokens.A + tokens.B);
    expect
      .soft(
        childResults.map((message) => message.usage?.totalTokens),
        "forwarded tokens on child results A and B",
      )
      .toEqual([tokens.A, tokens.B]);
  });

  it.each([
    {
      case: "empty-session dispatch",
      server: "s",
      scope: "mcp__s__*",
      toolName: "ping",
      session: "",
    },
    {
      case: "wildcard spanning the server name",
      server: "foo__bar",
      scope: "mcp__foo__*",
      toolName: "read",
    },
  ])(
    "declares pending MCP tools in the first request with $case",
    async ({ server, scope, toolName, session }) => {
      const id = "pending-mcp";
      const namespace = `mcp__${server}`;
      const tool = `${namespace}__${toolName}`;
      const listGatePath = join(root, "release-tools");
      const parent = await openParent(undefined, true, true, (pi) => {
        pi.registerMcpServer(server, {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("./mcp-server.ts", import.meta.url)),
            server,
            logPath,
            listGatePath,
            toolName,
          ],
          exposure: "deferred",
        });
      });
      let firstChildTools: string[] | undefined;
      const run = { task: id, tools: [scope], ...(session === undefined ? {} : { session }) };
      const respondToLaunch = (context: TranscriptContext) => {
        const names = getCurrentTools(context.messages).map(({ name }) => name);
        if (!names.includes("subagent")) {
          firstChildTools = names;
          return fauxAssistantMessage("Dispatch response");
        }
        const last = context.messages.at(-1);
        return last?.role === "toolResult" && last.toolCallId === id
          ? waitForLaunch(last, `${id}-wait`)
          : fauxAssistantMessage("Parent finished");
      };
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("subagent", { runs: [run] }, { id }), {
          stopReason: "toolUse",
        }),
        respondToLaunch,
        respondToLaunch,
        respondToLaunch,
      ]);

      let preflightReachedServer = false;
      const getAllTools = parent.getAllTools.bind(parent);
      // Observe what the native MCP hook reads without changing its reach or replacing the hook.
      const observer = vi.spyOn(parent, "getAllTools").mockImplementation(() =>
        getAllTools().map((definition) => {
          const { reachesTools } = definition;
          if (definition.name !== "subagent" || !reachesTools) return definition;
          return {
            ...definition,
            reachesTools: (input) => {
              const reach = reachesTools(input);
              preflightReachedServer ||=
                reach === "all" || reach.some((entry) => entry.includes(namespace));
              return reach;
            },
          };
        }),
      );
      let pending: Promise<void> | undefined;
      try {
        await vi.waitFor(
          async () =>
            expect(await serverEvents()).toContainEqual(
              expect.objectContaining({ event: "tools/list", server }),
            ),
          { timeout: SERVER_READY_TIMEOUT_MS },
        );
        expect(parent.getCallableToolNames()).not.toContain(tool);
        pending = parent.prompt(`Start a subagent with tools matching ${scope}`);
        // If preflight misses the server, keep its list blocked until the child's first request.
        await vi.waitFor(
          () => expect(preflightReachedServer || firstChildTools !== undefined).toBe(true),
          {
            timeout: SERVER_READY_TIMEOUT_MS,
          },
        );
      } finally {
        observer.mockRestore();
        await writeFile(listGatePath, "");
        await pending;
      }
      expect(result(parent, id).isError).not.toBe(true);
      expect(result(parent, `${id}-wait`)).toMatchObject({
        isError: false,
        details: { runs: [{ status: "done" }] },
      });
      await vi.waitFor(() => expect(parent.getCallableToolNames()).toContain(tool), {
        timeout: SERVER_READY_TIMEOUT_MS,
      });
      expect(firstChildTools).toContain(tool);
    },
  );

  it("forwards all exposure modes through parent hooks and delivers background results after the dispatch ends", async () => {
    const parent = await openParent(undefined, true, false);
    for (const name of SERVER_NAMES) {
      const id = `launch-${name}`;
      const tool = `mcp__${name}__ping`;
      plan(id, tool);
      await parent.prompt(id);
      expect(contentText(result(parent, `${id}-wait`).content)).toContain(
        `${name}/ping: server result`,
      );
      expect(calls).toContainEqual(
        expect.objectContaining({ toolName: tool, parentToolCallId: id }),
      );
      expect(injected.children.at(-1)?.messages).toContainEqual(
        expect.objectContaining({ role: "toolResult", toolName: tool, isError: false }),
      );
    }

    plan("blocked", "mcp__alpha__write");
    await parent.prompt("blocked");
    expect(contentText(result(parent, "blocked-wait").content)).toContain(BLOCK_REASON);
    expect(injected.children.at(-1)?.messages).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolName: "mcp__alpha__write", isError: true }),
    );
    expect(
      (await serverEvents()).filter((event) => event.event === "call" && event.tool === "write"),
    ).toEqual([]);

    const pending = gate();
    plan("background", "mcp__alpha__ping", { gate: pending });
    const turn = parent.prompt("background");
    let backgroundSession: string;
    try {
      await vi.waitFor(
        () => expect(parent.getLastAssistantText()).toBe("Parent finished dispatching"),
        {
          timeout: SERVER_READY_TIMEOUT_MS,
        },
      );
      expect(parent.isStreaming).toBe(true);
      const receipt = result(parent, "background");
      expect(contentText(receipt.content)).toContain("Started 1 background run");
      [backgroundSession] = launchedSessions(receipt);
      expect(calls.some((call) => call.parentToolCallId === "background")).toBe(false);
    } finally {
      pending.release();
      await turn;
    }
    const followUp = parent.messages.findIndex(
      (message) =>
        message.role === "custom" &&
        message.customType === "pi-subagent-result" &&
        contentText(message.content).includes(`session ${backgroundSession}`) &&
        contentText(message.content).includes("alpha/ping: server result"),
    );
    expect(followUp).toBeGreaterThanOrEqual(0);
    expect(parent.messages.slice(followUp + 1)).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        content: expect.arrayContaining([{ type: "text", text: "Parent acknowledged the result" }]),
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ toolName: "mcp__alpha__ping", parentToolCallId: "background" }),
    );
    expect(parent.getLastAssistantText()).toBe("Parent acknowledged the result");
    expect((await serverEvents()).filter((event) => event.event === "start")).toHaveLength(3);
  });

  it("excludes discovered MCP providers from children while retaining unrelated extensions", async () => {
    const providerPath = fileURLToPath(new URL("./fixtures/mcp-provider.ts", import.meta.url));
    const retainedPath = fileURLToPath(
      new URL("./fixtures/retained-extension.ts", import.meta.url),
    );
    const settings = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    settings.setExtensionPaths([providerPath, retainedPath]);
    await settings.flush();
    const parent = await openParent();
    const provider = parent.getAllTools().find((tool) => tool.name === "mcp__fixture__ping");
    expect(provider).toBeDefined();
    const parentExtensions = parent.resourceLoader.getExtensions().extensions;
    const retained = parentExtensions.find((item) => item.tools.has("fixture_helper"));
    expect(retained).toBeDefined();
    if (!provider || !retained) throw new Error("Discovered fixture extensions were not loaded");
    expect(parentExtensions.map((item) => item.sourceInfo.path)).toContain(
      provider.sourceInfo.path,
    );
    plan("filtered-extensions", "mcp__alpha__ping");
    await parent.prompt("filtered-extensions");
    expect(contentText(result(parent, "filtered-extensions-wait").content)).toContain(
      "alpha/ping: server result",
    );
    expect(injected.children).toHaveLength(1);
    const child = injected.children[0];
    expect(child.resourceLoader).toBeInstanceOf(sdk.DefaultResourceLoader);
    expect(child.resourceLoader.getExtensions().errors).toEqual([]);
    const childPaths = child.resourceLoader
      .getExtensions()
      .extensions.map((item) => item.sourceInfo.path);
    expect(childPaths).not.toContain(provider.sourceInfo.path);
    expect(childPaths).toContain(retained.sourceInfo.path);
    expect(child.getAllTools().some((tool) => tool.name === "mcp__fixture__ping")).toBe(false);
    expect(
      child.getAllTools().find((tool) => tool.name === "mcp__alpha__ping")?.sourceInfo.path,
    ).toBe("<inline:pi-subagent-parent-tools>");
  });

  it("freezes declarations on first open and replays only callable recorded names on restart", async () => {
    const settings = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    settings.setExtensionPaths([
      fileURLToPath(new URL("./fixtures/retained-extension.ts", import.meta.url)),
    ]);
    await settings.flush();
    let api: ExtensionAPI | undefined;
    const capture: ExtensionFactory = (pi) => {
      api = pi;
    };
    const connect = async (parent: AgentSession, name: string) => {
      if (!api) throw new Error("Parent extension was not loaded");
      api.registerMcpServer(name, {
        command: process.execPath,
        args: [fileURLToPath(new URL("./mcp-server.ts", import.meta.url)), name, logPath],
        exposure: "deferred",
      });
      await vi.waitFor(
        () => expect(parent.getCallableToolNames()).toContain(`mcp__${name}__write`),
        {
          timeout: SERVER_READY_TIMEOUT_MS,
        },
      );
    };
    const tools = [
      "mcp__recorded__write",
      "read",
      "fixture_helper",
      "mcp__recorded__ping",
      "edit",
      "mcp__second__*",
      "mcp__dropped__*",
      "mcp__late__*",
    ];
    const requests: Array<ReturnType<typeof getCurrentTools>> = [];
    const run = async (
      parent: AgentSession,
      id: string,
      target: Pick<Dispatch["run"], "session" | "tools">,
      tool?: string,
    ) => {
      let childRequested = false;
      const reply = (context: TranscriptContext) => {
        const declarations = getCurrentTools(context.messages);
        const last = context.messages.at(-1);
        if (declarations.some(({ name }) => name === "subagent")) {
          return last?.role === "toolResult" && last.toolCallId === id
            ? waitForLaunch(last, `${id}-wait`)
            : fauxAssistantMessage("Parent finished");
        }
        if (childRequested) return fauxAssistantMessage("Child finished");
        childRequested = true;
        requests.push(declarations);
        return tool
          ? fauxAssistantMessage(fauxToolCall(tool, {}), { stopReason: "toolUse" })
          : fauxAssistantMessage("Child finished");
      };
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("subagent", { runs: [{ task: id, ...target }] }, { id }),
          {
            stopReason: "toolUse",
          },
        ),
        ...Array.from({ length: 4 }, () => reply),
      ]);
      await parent.prompt(id);
      expect(result(parent, id).isError).not.toBe(true);
      expect(result(parent, `${id}-wait`)).toMatchObject({
        isError: false,
        details: { runs: [{ status: "done" }] },
      });
      return requests.at(-1)?.map(({ name }) => name);
    };
    const first = await openParent(undefined, true, true, capture);
    await connect(first, "recorded");
    await connect(first, "second");
    await connect(first, "dropped");
    const recorded = [
      "mcp__recorded__ping",
      "mcp__recorded__write",
      "mcp__second__ping",
      "mcp__second__write",
    ];
    const dropped = ["mcp__dropped__ping", "mcp__dropped__write"];
    const local = ["read", "edit", "fixture_helper"];
    const initial = [...local, ...recorded, ...dropped];
    expect(await run(first, "freeze-first", { tools })).toEqual(initial);
    const session = childId(first);
    const file = first.sessionFile;
    if (!file) throw new Error("Expected a persisted parent session");
    expect(await run(first, "freeze-empty", { tools: ["mcp__late__*"] })).toEqual([]);
    const emptySession = childId(first);
    await connect(first, "late");
    expect(await run(first, "freeze-live", { session }, recorded[0])).toEqual(initial);
    expect(requests[2]).toEqual(requests[0]);
    expect(calls).toContainEqual(
      expect.objectContaining({ toolName: recorded[0], parentToolCallId: "freeze-live" }),
    );
    expect(await run(first, "freeze-new", { tools })).toEqual([
      ...initial,
      "mcp__late__ping",
      "mcp__late__write",
    ]);
    if (!api) throw new Error("Parent extension was not loaded");
    api.unregisterMcpServer("dropped");
    await vi.waitFor(() => expect(first.getCallableToolNames()).not.toContain(dropped[0]));
    expect(await run(first, "freeze-unavailable", { session }, dropped[0])).toEqual(initial);
    expect(injected.children[0].messages).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolName: dropped[0], isError: true }),
    );
    await closeParent(first);

    const resumed = await openParent(file, true, true, capture);
    await connect(resumed, "late");
    await connect(resumed, "second");
    await connect(resumed, "recorded");
    expect(await run(resumed, "freeze-reopened", { session })).toEqual([...local, ...recorded]);
    const parentTools = resumed.getCallableToolNames();
    expect(parentTools.indexOf(recorded[2])).toBeLessThan(parentTools.indexOf(recorded[0]));
    expect(requests[5]).toEqual(requests[0].slice(0, -dropped.length));
    expect(await run(resumed, "freeze-empty-reopened", { session: emptySession })).toEqual([]);
  });

  it("continues persisted children through a reopened parent and refuses a changed built-in runtime", async () => {
    const first = await openParent();
    plan("first-run", "mcp__alpha__ping");
    await first.prompt("first-run");
    expect(contentText(result(first, "first-run-wait").content)).toContain(
      "alpha/ping: server result",
    );
    const id = childId(first);
    // Captured from a real dispatch's session entry before declaration freezing.
    expect(first.sessionManager.getBranch()).toContainEqual(
      expect.objectContaining({
        customType: "pi-subagent-session",
        data: expect.objectContaining({
          id,
          runtime: "ad92a34668ee94aabbb1396bd3e3b3f5878157e75b6a5d2f345cb2a8786ceb3e",
        }),
      }),
    );
    const file = first.sessionFile;
    if (!file) throw new Error("Expected a persisted parent session");
    const firstChild = injected.children[0];
    const childFile = firstChild.sessionFile;
    if (!childFile) throw new Error("Expected a persisted child session");
    expect(await readFile(childFile, "utf8")).toContain("first-run");
    await closeParent(first);

    const resumed = await openParent(file);
    plan("continued-run", "mcp__alpha__ping", { session: id });
    await resumed.prompt("continued-run");
    expect(contentText(result(resumed, "continued-run-wait").content)).toContain(
      "alpha/ping: server result",
    );
    expect(injected.children).toHaveLength(2);
    expect(injected.children[1].sessionFile).toBe(childFile);
    expect(injected.children[1].sessionId).toBe(firstChild.sessionId);
    expect(injected.children[1].messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: expect.arrayContaining([
          expect.objectContaining({ type: "text", text: "first-run" }),
        ]),
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ toolName: "mcp__alpha__ping", parentToolCallId: "continued-run" }),
    );
    await closeParent(resumed);

    const changed = await openParent(file, false);
    expect(changed.getAllTools().some((tool) => tool.sourceInfo.path === "builtin:codemode")).toBe(
      false,
    );
    plan("refused-continuation", "mcp__alpha__ping", { session: id });
    await changed.prompt("refused-continuation");
    expect(result(changed, "refused-continuation")).toMatchObject({ isError: true });
    expect(contentText(result(changed, "refused-continuation").content)).toContain(
      "was created under settings that have changed since",
    );
    expect(injected.children).toHaveLength(2);
    expect((await serverEvents()).filter((event) => event.event === "start")).toHaveLength(9);
  });

  it.each([
    { fileState: "missing" },
    { fileState: "in a missing directory" },
    { fileState: "empty" },
    { fileState: "replaced by a different valid session" },
    { fileState: "replaced by a different legacy session" },
  ])(
    "refuses to resume a persisted child whose session file is $fileState",
    async ({ fileState }) => {
      const first = await openParent();
      plan("original-child", "mcp__alpha__ping");
      await first.prompt("Dispatch the original child");
      expect(result(first, "original-child-wait")).toMatchObject({
        isError: false,
        details: { runs: [{ status: "done" }] },
      });
      const id = childId(first);
      const parentFile = first.sessionFile;
      const childFile = injected.children[0]?.sessionFile;
      if (!parentFile || !childFile)
        throw new Error("Expected persisted parent and child session files");
      await closeParent(first);
      expect(sdk.SessionManager.open(childFile).getSessionId()).toBe(id);
      await rm(childFile);

      let resumeFile = parentFile;
      let replacementContents: Buffer | undefined;
      if (fileState === "in a missing directory") {
        resumeFile = join(root, "relocated-parent.jsonl");
        await rename(parentFile, resumeFile);
        await rmdir(dirname(childFile));
      } else if (fileState === "empty") {
        replacementContents = Buffer.alloc(0);
        await writeFile(childFile, replacementContents);
      } else if (fileState === "replaced by a different legacy session") {
        const header = {
          type: "session",
          version: 1,
          id: "foreign",
          timestamp: new Date().toISOString(),
          cwd,
        };
        const message = {
          type: "message",
          message: { role: "user", content: "Unrelated", timestamp: Date.now() },
        };
        replacementContents = Buffer.from(
          `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
        );
        await writeFile(childFile, replacementContents);
      } else if (fileState === "replaced by a different valid session") {
        const replacement = sdk.SessionManager.create(cwd, first.sessionManager.getSessionDir(), {
          parentSession: parentFile,
        });
        replacement.appendMessage({
          role: "user",
          content: "Unrelated session history",
          timestamp: Date.now(),
        });
        const replacementFile = replacement.getSessionFile();
        if (!replacementFile) throw new Error("Expected a persisted replacement session file");
        await rename(replacementFile, childFile);
        const replacementId = sdk.SessionManager.open(childFile).getSessionId();
        expect(replacementId).toBe(replacement.getSessionId());
        expect(replacementId).not.toBe(id);
        replacementContents = await readFile(childFile);
      }

      const resumed = await openParent(resumeFile);
      expect(childId(resumed)).toBe(id);
      plan("resume-child", "mcp__alpha__ping", { session: id });
      await resumed.prompt("Continue the recorded child");
      const { isError, content } = result(resumed, "resume-child");
      const text = contentText(content);
      expect.soft(isError, text).toBe(true);
      expect.soft(text).toMatch(/\b(?:missing|belongs to another session)\b/i);
      expect.soft(text.replace(childFile, "")).toContain(id);
      expect.soft(text).toContain(childFile);
      await closeParent(resumed);
      expect
        .soft(injected.children, "No child SDK session should be created on resume")
        .toHaveLength(1);
      if (replacementContents === undefined) {
        await expect
          .soft(access(childFile), "The missing file should stay missing")
          .rejects.toMatchObject({
            code: "ENOENT",
          });
        if (fileState === "in a missing directory") {
          await expect
            .soft(access(dirname(childFile)), "The session directory should stay missing")
            .rejects.toMatchObject({
              code: "ENOENT",
            });
        }
      } else {
        const actual = await readFile(childFile);
        expect
          .soft(
            actual.equals(replacementContents),
            "The replacement file should remain byte-for-byte intact",
          )
          .toBe(true);
      }
    },
  );
});
