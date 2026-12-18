import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type ResourceDiagnostic,
  SettingsManager,
  type Skill,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentError } from "../src/errors.js";
import { WORKFLOW_SKILL } from "../src/names.js";
import {
  type ActiveRun,
  type Host,
  type RunRecord,
  resolveModel,
  SubagentRegistry,
} from "../src/runner.js";
import type { SessionSpec } from "../src/spec.js";
import { assistant, host, model, modelRegistry, parentContext, spec, usage } from "./fixtures.js";
import { MockAgentSession, sdk, sessions, trustGet } from "./sdk-mock.js";

function setupGate() {
  // Promise executors run synchronously, so release is assigned before this function returns.
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("resolveModel", () => {
  const unique = model();
  const shared = model("shared");
  const another = model("shared", "anthropic");
  const nested = model("vendor/model");
  const registry = modelRegistry([unique, shared, another, nested]);

  it.each([
    ["openai/shared", shared],
    ["anthropic/shared", another],
    ["unique", unique],
    ["openai/vendor/model", nested],
    ["vendor/model", nested],
  ])("resolves %s", (ref, expected) => {
    expect(resolveModel(registry, ref)).toBe(expected);
  });

  it("rejects a catalogued qualified reference that is unavailable without consulting find", () => {
    const unavailable = model("unavailable");
    const registry = modelRegistry([unavailable, nested]);
    vi.mocked(registry.getAvailable).mockReturnValue([nested]);
    expect(() => resolveModel(registry, "openai/unavailable")).toThrow(
      /Unknown or unavailable model/,
    );
    expect(resolveModel(registry, "vendor/model")).toBe(nested);
    expect(registry.find).not.toHaveBeenCalled();
  });

  it("rejects an ambiguous bare id with provider choices", () => {
    expect(() => resolveModel(registry, "shared")).toThrow(
      /ambiguous.*openai\/shared.*anthropic\/shared/,
    );
  });

  it.each(["missing", "missing/shared"])("rejects unknown model %s", (ref) => {
    expect(() => resolveModel(registry, ref)).toThrow(/Unknown or unavailable model/);
  });
});

describe("SubagentRegistry", () => {
  let registry: SubagentRegistry;
  const persist = vi.fn<(spec: SessionSpec) => void>();
  const changed = vi.fn<() => void>();
  const finished = vi.fn<(run: RunRecord) => void>();
  const reset = vi.fn<(retiring: readonly ActiveRun[]) => void>();

  function awaitFinished(active: ActiveRun): Promise<RunRecord> {
    return vi.waitFor(() => {
      const call = finished.mock.calls.find(([run]) => run === active.run);
      if (!call) throw new Error(`Run ${active.run.session} was not published`);
      return call[0];
    });
  }

  beforeEach(() => {
    registry = new SubagentRegistry(changed, persist, { finish: finished, reset });
  });
  afterEach(async () => {
    await registry.replaceBranch();
  });

  it("creates lazily and persists the session file when first opened", async () => {
    const { id: savedId, ...scope } = spec({ role: "Inspect only", agent: undefined });
    const id = registry.create(scope);
    expect(id).not.toBe(savedId);
    expect(registry.specs()).toEqual([{ ...scope, id }]);
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    const active = registry.start(
      { ...host(), parentSessionFile: "/sessions/parent.jsonl" },
      id,
      "inspect",
    );
    expect(active.run).not.toHaveProperty("excludeTools");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sdk.SessionManager.create).toHaveBeenCalledWith(scope.cwd, "/sessions", {
      id,
      parentSession: "/sessions/parent.jsonl",
    });
    expect(sdk.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: model(), thinkingLevel: "low", tools: ["read", "mcp__"] }),
    );
    expect(
      sdk.DefaultResourceLoader.mock.instances[0].options?.appendSystemPromptOverride?.(["base"]),
    ).toEqual(["base", "Inspect only"]);
    expect(sessions[0].setSessionName).toHaveBeenCalledWith("scout");
    expect(sessions[0].bindExtensions).toHaveBeenCalledWith({});
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(persist.mock.calls[0][0])).toBe(
      `{"name":"scout","cwd":"/workspace","tools":["read"],"model":"openai/unique","thinking":"low","role":"Inspect only","id":"${id}","file":"/sessions/${id}.jsonl","runtime":"4422240791a6a847c28ed388e049fc04f7580ce0e4f06068708caa3f734ac306"}`,
    );
    sessions[0].finish(assistant());
    expect(await awaitFinished(active)).toMatchObject({
      status: "done",
      output: "Task complete",
      usage: { ...usage(), turns: 1, contextTokens: 100 },
    });
    expect(sessions[0].listeners.size).toBe(0);
    expect(registry.lastRun(id)?.record).toBe(active.run);
    expect(registry.activeRun(id)).toBeUndefined();
    expect(finished).toHaveBeenCalledExactlyOnceWith(active.run);
  });

  it("records the last run duration only after the run settles", async () => {
    const id = registry.create(spec());
    expect(registry.lastRun(id)?.ranMs).toBeUndefined();
    const active = registry.start(host(), id, "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(registry.lastRun(id)?.ranMs).toBeUndefined();
    sessions[0].finish();
    await awaitFinished(active);
    expect(registry.lastRun(id)?.ranMs).toBeTypeOf("number");
    expect(registry.lastRun(id)?.ranMs).toBeGreaterThanOrEqual(0);
  });

  describe("agent configuration", () => {
    let directory: string;
    let dispatchHost: Host;
    let sessionSpec: SessionSpec;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), "pi-subagent-runner-"));
      vi.stubEnv("PI_CODING_AGENT_DIR", directory);
      sdk.getAgentDir.mockReturnValue(directory);
      dispatchHost = host({
        cwd: directory,
        parentSessionDir: directory,
        parent: parentContext({ cwd: directory }),
      });
      sessionSpec = spec({ cwd: directory });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    });

    it.each([undefined, "saved-scout"])(
      "copies agent=%s from the spec into each run",
      async (agent) => {
        const id = registry.create({ ...sessionSpec, agent });
        for (const turn of [1, 2]) {
          const active = registry.start(dispatchHost, id, "task");
          expect(active.run.agent).toBe(agent);
          await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(turn));
          sessions[0].finish(assistant());
          expect((await awaitFinished(active)).agent).toBe(agent);
        }
      },
    );

    it.each(["Inspect only", undefined, ""])(
      "applies the defined role prompt: %j",
      async (role) => {
        const active = registry.start(
          dispatchHost,
          registry.create({ ...sessionSpec, role }),
          "task",
        );
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        const override =
          sdk.DefaultResourceLoader.mock.instances[0].options?.appendSystemPromptOverride;
        if (!override) throw new Error("Missing appendSystemPromptOverride");
        const base = ["Base instructions", "Project instructions"];
        if (role === undefined) {
          expect(override(base)).toBe(base);
        } else {
          expect(override(base)).toEqual([...base, role]);
          expect(override([])).toEqual([role]);
        }
        expect(base).toEqual(["Base instructions", "Project instructions"]);
        sessions[0].finish();
        await awaitFinished(active);
      },
    );

    it("removes only the workflow skill while preserving other skills and metadata", async () => {
      const active = registry.start(dispatchHost, registry.create(sessionSpec), "task");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const override = sdk.DefaultResourceLoader.mock.instances[0].options?.skillsOverride;
      if (!override) throw new Error("Missing skillsOverride");
      const skills: Skill[] = ["review", WORKFLOW_SKILL, `${WORKFLOW_SKILL}-extra`].map((name) => ({
        name,
        description: `Instructions for ${name}`,
        filePath: join(directory, "skills", name, "SKILL.md"),
        baseDir: join(directory, "skills", name),
        sourceInfo: {
          path: join(directory, "skills", name, "SKILL.md"),
          source: "local",
          scope: "project",
          origin: "top-level",
        },
        disableModelInvocation: true,
      }));
      const diagnostics: ResourceDiagnostic[] = [
        { type: "warning", message: "Existing warning", path: join(directory, "skills") },
      ];
      const base = { skills, diagnostics };
      const result = override(base);
      expect(result).toEqual({ skills: [skills[0], skills[2]], diagnostics });
      expect(result.skills[0]).toBe(skills[0]);
      expect(result.skills[1]).toBe(skills[2]);
      expect(result.diagnostics).toBe(diagnostics);
      expect(base.skills).toEqual(skills);
      expect(base.skills).toHaveLength(3);
      expect(override({ skills: [], diagnostics })).toEqual({ skills: [], diagnostics });
      sessions[0].finish();
      await awaitFinished(active);
    });

    it("does not register or allow the removed memory tool", async () => {
      const id = registry.create({ ...sessionSpec, agent: "saved-scout" });
      const active = registry.start(dispatchHost, id, "task");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(sdk.createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({ tools: ["read", "mcp__"] }),
      );
      expect(sdk.DefaultResourceLoader.mock.instances[0].tools.has("agent_memory")).toBe(false);
      expect(sessions[0].tools.has("agent_memory")).toBe(false);
      sessions[0].finish();
      await awaitFinished(active);
    });
  });

  it("starts without queued steering or tool activity", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    expect(active.steering).toEqual([]);
    expect(active.tools).toEqual(new Map());
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sessions[0].steer).not.toHaveBeenCalled();
    sessions[0].finish();
    await awaitFinished(active);
  });

  it("steers a live session through the SDK without buffering", async () => {
    const id = registry.create(spec());
    const active = registry.start(host(), id, "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const session = sessions[0];
    await registry.steer([id], "Focus on the tests");
    expect(session.steer).toHaveBeenCalledExactlyOnceWith("Focus on the tests", undefined, {
      source: "extension",
    });
    expect(active.steering).toEqual([]);
    session.finish();
    await awaitFinished(active);
    await expect(registry.steer([id], "Too late")).rejects.toEqual(
      new SubagentError(
        "NO_RUNNING_SUBAGENTS",
        `Not running: ${id}. Continue a finished session with subagent.`,
        {
          skipped: [id],
        },
      ),
    );
  });

  it.each(["finishes", "is stopped"] as const)(
    "reports partial steering delivery when a target %s during its input hook",
    async (outcome) => {
      const id = registry.create(spec());
      const otherId = registry.create(spec());
      const active = registry.start(host(), id, "first task");
      const other = registry.start(host(), otherId, "second task");
      await vi.waitFor(() => {
        expect(sessions[0]?.prompt).toHaveBeenCalledWith("first task", expect.anything());
        expect(sessions[1]?.prompt).toHaveBeenCalledWith("second task", expect.anything());
      });
      const gate = setupGate();
      sessions[0].steer.mockImplementationOnce(async () => {
        await gate.promise;
        return "queued";
      });
      const delivery = expect(registry.steer([id, otherId], "Review the result")).resolves.toEqual({
        steered: [other.run],
        skipped: [expect.objectContaining({ id })],
        failures: [],
      });
      try {
        await vi.waitFor(() => expect(sessions[0].steer).toHaveBeenCalledTimes(1));
        if (outcome === "finishes") {
          sessions[0].finish();
          await vi.waitFor(() => expect(active.run.status).toBe("done"));
        } else {
          sessions[0].abort.mockResolvedValueOnce(undefined);
          active.controller.abort();
          expect(sessions[0].abort).toHaveBeenCalledTimes(1);
          expect(active.run.status).toBe("running");
        }
        gate.release();
        await delivery;
        expect(sessions[1].steer).toHaveBeenCalledExactlyOnceWith("Review the result", undefined, {
          source: "extension",
        });
      } finally {
        gate.release();
        if (outcome === "is stopped") sessions[0].finish();
        sessions[1].finish();
      }
      await Promise.all([awaitFinished(active), awaitFinished(other)]);
    },
  );

  it("delivers buffered steering in order and awaits it before prompting", async () => {
    const opening = setupGate();
    const steering = setupGate();
    const session = new MockAgentSession(undefined);
    session.prompt.mockResolvedValue(undefined);
    session.steer.mockImplementationOnce(async () => {
      await steering.promise;
      return "queued";
    });
    sdk.createAgentSession.mockImplementationOnce(async () => {
      await opening.promise;
      return { session };
    });
    const id = registry.create(spec());
    const active = registry.start(host(), id, "task");
    try {
      await vi.waitFor(() => expect(sdk.createAgentSession).toHaveBeenCalledTimes(1));
      await registry.steer([id], "First instruction");
      await registry.steer([id], "Second instruction");
      expect(active.steering).toEqual(["First instruction", "Second instruction"]);
      expect(session.steer).not.toHaveBeenCalled();
      expect(session.prompt).not.toHaveBeenCalled();
      opening.release();
      await vi.waitFor(() => expect(session.steer).toHaveBeenCalledTimes(1));
      expect(session.steer).toHaveBeenNthCalledWith(1, "First instruction", undefined, {
        source: "extension",
      });
      expect(session.prompt).not.toHaveBeenCalled();
      steering.release();
      expect((await awaitFinished(active)).status).toBe("done");
      expect(session.steer).toHaveBeenCalledTimes(2);
      expect(session.steer).toHaveBeenNthCalledWith(2, "Second instruction", undefined, {
        source: "extension",
      });
      expect(session.prompt).toHaveBeenCalledExactlyOnceWith("task", {
        expandPromptTemplates: false,
        source: "extension",
      });
      expect(session.steer.mock.invocationCallOrder[1]).toBeLessThan(
        session.prompt.mock.invocationCallOrder[0],
      );
      expect(active.steering).toEqual([]);
    } finally {
      opening.release();
      steering.release();
    }
  });

  it("steers a queued continuation before it starts, without sending twice", async () => {
    const id = registry.create(spec());
    const first = registry.start(host(), id, "first");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    const session = sessions[0];
    session.finish();
    await awaitFinished(first);
    const occupied = Array.from({ length: 4 }, () =>
      registry.start(host(), registry.create(spec()), "occupy"),
    );
    await vi.waitFor(() =>
      expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(5),
    );
    const continuation = registry.start(host(), id, "continue");
    expect(continuation.run.status).toBe("queued");
    await registry.steer([id], "Review the result");
    expect(session.steer).toHaveBeenCalledExactlyOnceWith("Review the result", undefined, {
      source: "extension",
    });
    expect(continuation.steering).toEqual([]);
    expect(continuation.run.status).toBe("queued");
    expect(session.prompt).toHaveBeenCalledTimes(1);
    sessions[1].finish();
    await awaitFinished(occupied[0]);
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));
    session.finish();
    expect((await awaitFinished(continuation)).status).toBe("done");
    expect(session.steer).toHaveBeenCalledTimes(1);
    expect(continuation.steering).toEqual([]);
    for (const blocker of sessions.slice(2)) blocker.finish();
    await Promise.all(occupied.map(awaitFinished));
  });

  it("rejects steering unknown and idle sessions", async () => {
    await expect(registry.steer(["missing"], "instruction")).rejects.toEqual(
      new SubagentError("UNKNOWN_SESSION", 'Unknown subagent session "missing".', {
        session: "missing",
      }),
    );
    const id = registry.create(spec());
    await expect(registry.steer([id], "instruction")).rejects.toEqual(
      new SubagentError(
        "NO_RUNNING_SUBAGENTS",
        `Not running: ${id}. Continue a finished session with subagent.`,
        {
          skipped: [id],
        },
      ),
    );
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
  });

  it("keeps a finishing session unavailable until rejected steering has settled", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const gate = setupGate();
    sessions[0].steer.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error("Steering refused");
    });
    const rejected = expect(registry.steer([active.run.session], "instruction")).resolves.toEqual({
      steered: [],
      skipped: [],
      failures: [
        {
          session: active.run.session,
          name: active.run.name,
          error: "STEER_FAILED",
          message: "Steering refused",
        },
      ],
    });
    try {
      sessions[0].finish();
      await vi.waitFor(() => expect(active.run.status).toBe("done"));
      expect(() => registry.checkContinuable(host(), active.run.session)).toThrow(
        /already running/,
      );
      await expect(registry.steer([active.run.session], "too late")).rejects.toThrow(/Not running/);
      expect(sessions[0].clearQueue).not.toHaveBeenCalled();
    } finally {
      gate.release();
    }
    await rejected;
    expect((await awaitFinished(active)).status).toBe("done");
    expect(sessions[0].clearQueue).toHaveBeenCalledExactlyOnceWith();
    expect(() => registry.checkContinuable(host(), active.run.session)).not.toThrow();
  });

  it("waits for in-flight steering before shutdown disposes the session", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const gate = setupGate();
    sessions[0].steer.mockImplementationOnce(async () => {
      await gate.promise;
      return "queued";
    });
    const sending = Promise.allSettled([registry.steer([active.run.session], "instruction")]);
    const shutdownFinished = vi.fn();
    let closing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(sessions[0].steer).toHaveBeenCalledTimes(1));
      closing = registry.replaceBranch().then(shutdownFinished);
      await vi.waitFor(() => expect(active.run.status).toBe("aborted"));
      expect(shutdownFinished).not.toHaveBeenCalled();
      expect(sessions[0].dispose).not.toHaveBeenCalled();
    } finally {
      gate.release();
      await Promise.all([sending, closing]);
    }
    expect(sessions[0].clearQueue).toHaveBeenCalledExactlyOnceWith();
    expect(sessions[0].dispose).toHaveBeenCalledExactlyOnceWith();
  });

  it("initializes the last event time from the start while the session is still opening", async () => {
    const opening = setupGate();
    const session = new MockAgentSession(undefined);
    session.prompt.mockResolvedValue(undefined);
    sdk.createAgentSession.mockImplementationOnce(async () => {
      await opening.promise;
      return { session };
    });
    const active = registry.start(host(), registry.create(spec()), "task");
    try {
      await vi.waitFor(() => expect(sdk.createAgentSession).toHaveBeenCalledTimes(1));
      expect(active.run).toMatchObject({ status: "running", startedAt: expect.any(Number) });
      expect(active.lastEventAt).toBe(active.run.startedAt);
      expect(session.subscribe).not.toHaveBeenCalled();
      expect(session.prompt).not.toHaveBeenCalled();
    } finally {
      opening.release();
      await awaitFinished(active);
    }
  });

  it("refreshes the last event time on successive session events", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const session = sessions[0];
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      expect(active.lastEventAt).toBe(active.run.startedAt);
      session.emit({ type: "agent_start" });
      expect(active.lastEventAt).toBe(1000);

      now.mockReturnValue(2000);
      expect(active.lastEventAt).toBe(1000);
      session.emit({ type: "message_end", message: assistant() });
      expect(active.lastEventAt).toBe(2000);

      session.finish();
      await awaitFinished(active);
    } finally {
      now.mockRestore();
    }
  });

  it.each([false, true])("records tool progress and call IDs with isError=%s", async (isError) => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const session = sessions[0];
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      session.emit({
        type: "message_end",
        message: assistant({
          content: [
            { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
          ],
        }),
      });
      expect(active.run.items).toEqual([
        { type: "toolCall", id: "call-1", name: "read", args: { path: "README.md" } },
      ]);
      session.emit({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "read",
        args: { path: "README.md" },
      });
      expect(active.tools).toEqual(new Map([["call-1", { startedAt: 1000, output: "" }]]));
      now.mockReturnValue(1500);
      session.emit({
        type: "tool_execution_update",
        toolCallId: "call-1",
        toolName: "read",
        args: { path: "README.md" },
        partialResult: {
          content: [
            { type: "text", text: "  First" },
            { type: "image", data: "", mimeType: "image/png" },
            { type: "text", text: "Second" },
          ],
          details: {},
        },
      });
      expect(active.tools.get("call-1")).toEqual({ startedAt: 1000, output: "  First\nSecond" });
      now.mockReturnValue(2000);
      session.emit({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "read",
        isError,
        result: {
          content: [
            { type: "text", text: "Final" },
            { type: "image", data: "", mimeType: "image/png" },
            { type: "text", text: "Result  " },
          ],
          details: {},
        },
      });
      expect(active.tools.get("call-1")).toEqual({
        startedAt: 1000,
        endedAt: 2000,
        isError,
        output: "Final\nResult  ",
      });
      session.finish();
      await awaitFinished(active);
    } finally {
      now.mockRestore();
    }
  });

  it.each(["partial", "final"])(
    "retains the last Unicode code points of joined %s tool output",
    async (stage) => {
      const active = registry.start(host(), registry.create(spec()), "task");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const session = sessions[0];
      const outputLimitCodePoints = 2000;
      const lastLine = "尾";
      const suffix = `\n${lastLine}`;
      const retained = "😀".repeat(outputLimitCodePoints - [...suffix].length);
      const result = {
        content: [
          { type: "text", text: `discard${retained}` },
          { type: "image", data: "", mimeType: "image/png" },
          { type: "text", text: lastLine },
        ],
        details: {},
      };
      session.emit({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "read",
        args: {},
      });
      if (stage === "partial") {
        session.emit({
          type: "tool_execution_update",
          toolCallId: "call-1",
          toolName: "read",
          args: {},
          partialResult: result,
        });
      } else {
        session.emit({
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "read",
          result,
          isError: false,
        });
      }
      expect(active.tools.get("call-1")?.output).toBe(`${retained}${suffix}`);
      session.finish();
      await awaitFinished(active);
    },
  );

  it("keeps the joined assistant text when the final assistant message only calls a tool", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const session = sessions[0];
    session.emit({
      type: "message_end",
      message: assistant({
        stopReason: "toolUse",
        content: [
          { type: "text", text: "  First" },
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: "Second  " },
          { type: "toolCall", id: "call-1", name: "read", arguments: {} },
        ],
      }),
    });
    session.finish(
      assistant({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call-2", name: "read", arguments: {} }],
      }),
    );
    expect(await awaitFinished(active)).toMatchObject({ status: "done", output: "First\nSecond" });
  });

  it("fails when the output limit is reached with only whitespace", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].finish(
      assistant({ stopReason: "length", content: [{ type: "text", text: " \t\n " }] }),
    );
    expect(await awaitFinished(active)).toMatchObject({
      status: "failed",
      output: "",
      error: "The output token limit cut the reply short.",
    });
  });

  it.each(["stop", "error"] as const)(
    "keeps event output and final %s status after compaction shortens history",
    async (stopReason) => {
      const id = registry.create(spec());
      const first = registry.start(host(), id, "old turn");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
      const session = sessions[0];
      session.finish(assistant({ content: [{ type: "text", text: "Old output" }] }));
      await awaitFinished(first);
      const active = registry.start(host(), id, "new turn");
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));
      session.emit({
        type: "message_end",
        message: assistant({ content: [{ type: "text", text: "New output" }] }),
      });
      session.messages.splice(0);
      session.emit({
        type: "compaction_end",
        reason: "threshold",
        result: undefined,
        aborted: false,
        willRetry: false,
      });
      session.endTurn(assistant({ stopReason, errorMessage: "provider failed", content: [] }));
      expect(session.messages).toHaveLength(1);
      session.finish();
      expect(await awaitFinished(active)).toMatchObject({
        status: stopReason === "error" ? "failed" : "done",
        output: "New output",
        usage: { ...usage(2), turns: 2, contextTokens: stopReason === "error" ? 0 : 100 },
      });
      if (stopReason === "error") expect(active.run.error).toBe("provider failed");
      expect(session.listeners.size).toBe(0);
    },
  );

  it("records assistant text and context when the provider sends partial usage", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    // Pi forwards provider usage even when it omits fields required by the SDK type.
    expect(() =>
      sessions[0].finish(assistant({ usage: { input: 10, output: 20, totalTokens: 30 } as Usage })),
    ).not.toThrow();
    expect(await awaitFinished(active)).toMatchObject({
      status: "done",
      output: "Task complete",
      usage: {
        input: 10,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 30,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        turns: 1,
        contextTokens: 30,
      },
    });
  });

  it("records the provider error, text and model when assistant usage is absent", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const session = sessions[0];
    session.emit({ type: "message_end", message: assistant() });
    const failed = assistant({
      stopReason: "error",
      errorMessage: "provider failed",
      content: [{ type: "text", text: "Partial output" }],
      model: "reported-model",
    });
    Reflect.deleteProperty(failed, "usage");
    expect(() => session.finish(failed)).not.toThrow();
    expect(await awaitFinished(active)).toMatchObject({
      status: "failed",
      error: "provider failed",
      output: "Partial output",
      model: "openai/reported-model",
      usage: { ...usage(), turns: 2, contextTokens: 100 },
    });
  });

  it("adds partial tool usage without counting the tool as an assistant turn", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].emit({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "model_tool",
        content: [],
        isError: false,
        timestamp: 0,
        usage: { input: 20, totalTokens: 20, cost: { input: 2, total: 2 } } as Usage,
      },
    });
    sessions[0].finish(assistant({ usage: usage() }));
    const assistantUsage = usage();
    expect((await awaitFinished(active)).usage).toEqual({
      ...assistantUsage,
      input: 30,
      totalTokens: 120,
      cost: { ...assistantUsage.cost, input: 3, total: 12 },
      turns: 1,
      contextTokens: 100,
    });
  });

  it("accumulates compaction usage without adding turns or replacing assistant context usage", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const session = sessions[0];
    session.endTurn(assistant());
    for (const summaryUsage of [usage(2), usage(3), { input: 5, totalTokens: 5 } as Usage]) {
      session.emit({
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        willRetry: false,
        result: {
          summary: "Summary",
          firstKeptEntryId: "entry-1",
          tokensBefore: 100,
          usage: summaryUsage,
        },
      });
    }
    session.finish();
    expect((await awaitFinished(active)).usage).toEqual({
      ...usage(6),
      input: 65,
      totalTokens: 605,
      turns: 1,
      contextTokens: 100,
    });
  });

  it("initializes dispatch fields from the spec and keeps scope across assistant messages", async () => {
    const scope = {
      cwd: "/agent-workspace",
      role: "Inspect only",
      tools: ["read", "bash"],
    };
    const id = registry.create(spec({ ...scope, model: "unique", thinking: "high" }));
    const active = registry.start(host(), id, "track model");
    expect(active.run).toMatchObject({
      ...scope,
      status: "queued",
      model: "unique",
      thinking: "high",
    });
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(active.run).toMatchObject({
      ...scope,
      status: "running",
      model: "unique",
      thinking: "high",
    });

    sessions[0].emit({
      type: "message_end",
      message: assistant({ provider: "anthropic", model: "first-model" }),
    });
    expect(active.run).toMatchObject({ model: "anthropic/first-model", thinking: "high" });

    sessions[0].finish(assistant({ provider: "openai", model: "second-model", usage: usage(2) }));
    expect(await awaitFinished(active)).toMatchObject({
      ...scope,
      status: "done",
      model: "openai/second-model",
      thinking: "high",
      usage: { ...usage(3), turns: 2, contextTokens: usage(2).totalTokens },
    });
  });

  it("reuses a live session with fixed settings and persists only its first open", async () => {
    const id = registry.create(spec());
    const first = registry.start(host(), id, "first");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    sessions[0].finish(assistant());
    await awaitFinished(first);
    const original = structuredClone(registry.specs()[0]);
    expect(() => registry.checkContinuable(host(), id)).not.toThrow();
    const second = registry.start(host(), id, "second");
    await vi.waitFor(() => expect(sessions[0].prompt).toHaveBeenCalledTimes(2));
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);
    expect(sdk.SessionManager.inMemory).toHaveBeenCalledWith(spec().cwd, { id });
    expect(sessions[0].setThinkingLevel).not.toHaveBeenCalled();
    expect(sessions[0].setActiveToolsByName).not.toHaveBeenCalled();
    expect(sessions[0].setModel).not.toHaveBeenCalled();
    sessions[0].finish(assistant({ content: [{ type: "text", text: "Second result" }] }));
    expect(await awaitFinished(second)).toMatchObject({
      output: "Second result",
      usage: { ...usage(), turns: 1 },
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(registry.specs()).toEqual([original]);
  });

  it.each([
    { builtins: { codemode: true, toolSearch: false } },
    { builtins: { codemode: false, toolSearch: true } },
    { projectTrusted: false },
  ] satisfies Partial<Host>[])(
    "refuses continuation after runtime settings change: %j",
    async (overrides) => {
      const id = registry.create(spec());
      const active = registry.start(host(), id, "first");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish();
      await awaitFinished(active);
      expect(() => registry.checkContinuable(host(), id)).not.toThrow();
      expect(() => registry.checkContinuable(host(overrides), id)).toThrow(
        `Subagent session ${id} was created under settings that have changed since (built-in extensions or project trust); start a new session.`,
      );
      expect(sdk.hasTrustRequiringProjectResources).not.toHaveBeenCalled();
    },
  );

  it("accepts unopened and legacy sessions without a runtime digest", async () => {
    const id = registry.create(spec());
    expect(() => registry.checkContinuable(host(), id)).not.toThrow();
    await registry.replaceBranch([spec({ file: "/sessions/saved-id.jsonl" })]);
    expect(() => registry.checkContinuable(host(), "saved-id")).not.toThrow();
    expect(() => registry.checkContinuable(host(), "missing")).toThrow(
      'Unknown subagent session "missing".',
    );
    expect(persist).not.toHaveBeenCalled();
  });

  it.each([{ excludeTools: [] }, { excludeTools: ["write"] }])(
    "checks archived exclusions $excludeTools",
    async ({ excludeTools }) => {
      const legacy: SessionSpec & { excludeTools: string[] } = {
        ...spec({ id: "legacy", file: "/sessions/legacy.jsonl" }),
        excludeTools,
      };
      // This is the runtimeConfig shape and property order from 6efd33a^.
      const oldRuntime = {
        tools: [...legacy.tools, "mcp__"],
        excludeTools: ["subagent", "subagent_control", ...legacy.excludeTools],
        disabledBuiltinExtensions: ["codemode", "tool-search"],
        projectTrusted: true,
      };
      legacy.runtime = createHash("sha256").update(JSON.stringify(oldRuntime)).digest("hex");
      await registry.replaceBranch([legacy]);
      if (excludeTools.length) {
        expect(() => registry.checkContinuable(host(), legacy.id)).toThrow();
        expect(sdk.SessionManager.open).not.toHaveBeenCalled();
        expect(sdk.createAgentSession).not.toHaveBeenCalled();
        return;
      }
      expect(() => registry.checkContinuable(host(), legacy.id)).not.toThrow();
      const active = registry.start(host(), legacy.id, "resume");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(sdk.SessionManager.open).toHaveBeenCalledExactlyOnceWith(legacy.file);
      expect(sdk.createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({ tools: oldRuntime.tools, excludeTools: oldRuntime.excludeTools }),
      );
      expect(persist).not.toHaveBeenCalled();
      sessions[0].finish();
      await awaitFinished(active);
    },
  );

  it("reopens a persisted session after restore without persisting again", async () => {
    const dispatchHost = host({ parentSessionFile: "/sessions/parent.jsonl" });
    const id = registry.create(spec());
    const first = registry.start(dispatchHost, id, "first");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].finish();
    await awaitFinished(first);
    const saved = structuredClone(registry.specs()[0]);
    await registry.replaceBranch([saved]);
    expect(() => registry.checkContinuable(dispatchHost, saved.id)).not.toThrow();
    const next = registry.start(dispatchHost, saved.id, "resume");
    await vi.waitFor(() => expect(sessions[1]?.prompt).toHaveBeenCalled());
    expect(sdk.SessionManager.open).toHaveBeenCalledExactlyOnceWith(saved.file);
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenCalledTimes(1);
    sessions[1].finish();
    await awaitFinished(next);
  });

  it("rejects a second start while the same session is active", async () => {
    const id = registry.create(spec());
    const active = registry.start(host(), id, "first");
    expect(() => registry.start(host(), id, "duplicate")).toThrow(/already running/);
    expect(() => registry.checkContinuable(host(), id)).toThrow(/already running/);
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
    expect(() => registry.start(host(), id, "duplicate")).toThrow(/already running/);
    expect(registry.activeRun(id)).toBe(active);
    sessions[0].finish();
    await awaitFinished(active);
  });

  it("limits runs to four and grants queued runs in FIFO order", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const runs = Array.from({ length: 7 }, (_, i) =>
        registry.start(host(), registry.create(spec()), `task-${i}`),
      );
      for (const active of runs) expect(active.run).not.toHaveProperty("startedAt");
      await vi.waitFor(() =>
        expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(4),
      );
      expect(runs.slice(0, 4).map((active) => active.run.startedAt)).toEqual([
        1000, 1000, 1000, 1000,
      ]);
      for (const active of runs.slice(4)) expect(active.run).not.toHaveProperty("startedAt");
      expect(runs.map((a) => a.run.status)).toEqual([
        "running",
        "running",
        "running",
        "running",
        "queued",
        "queued",
        "queued",
      ]);
      runs[5].controller.abort();
      expect((await awaitFinished(runs[5])).status).toBe("aborted");
      expect(runs[5].run).not.toHaveProperty("startedAt");
      expect(registry.lastRun(runs[5].run.session)).toEqual({ record: runs[5].run });
      expect(registry.activeRun(runs[5].run.session)).toBeUndefined();
      expect(sdk.createAgentSession).toHaveBeenCalledTimes(4);
      now.mockReturnValue(2000);
      sessions[2].finish();
      await awaitFinished(runs[2]);
      expect(registry.lastRun(runs[2].run.session)?.ranMs).toBe(1000);
      await vi.waitFor(() =>
        expect(sessions[4]?.prompt).toHaveBeenCalledWith("task-4", expect.anything()),
      );
      expect(runs[4].run.startedAt).toBe(2000);
      expect(runs[6].run.status).toBe("queued");
      expect(runs[6].run).not.toHaveProperty("startedAt");
      now.mockReturnValue(3000);
      sessions[0].finish();
      await awaitFinished(runs[0]);
      await vi.waitFor(() =>
        expect(sessions[5]?.prompt).toHaveBeenCalledWith("task-6", expect.anything()),
      );
      expect(runs[6].run.startedAt).toBe(3000);
      expect(sessions.flatMap((s) => s.prompt.mock.calls.map(([task]) => task))).toEqual([
        "task-0",
        "task-1",
        "task-2",
        "task-3",
        "task-4",
        "task-6",
      ]);
      for (const i of [1, 3, 4, 5]) sessions[i].finish();
      await Promise.all(runs.map(awaitFinished));
      expect(finished).toHaveBeenCalledTimes(7);
      expect(registry.activeRuns()).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("holds publication while a terminal run has a pending input hook", async () => {
    const id = registry.create(spec());
    const active = registry.start(host(), id, "work");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const gate = setupGate();
    sessions[0].steer.mockImplementationOnce(async () => {
      await gate.promise;
      return "queued";
    });
    const steering = expect(registry.steer([id], "late input")).rejects.toThrow(
      `Not running: ${id}. Continue a finished session with subagent.`,
    );
    try {
      await vi.waitFor(() => expect(sessions[0].steer).toHaveBeenCalledTimes(1));
      sessions[0].finish(assistant());
      await vi.waitFor(() => expect(active.run.status).toBe("done"));
      expect(registry.activeRun(id)).toBe(active);
      expect(finished).not.toHaveBeenCalled();
    } finally {
      gate.release();
    }
    await steering;
    expect(await awaitFinished(active)).toMatchObject({ status: "done" });
    expect(registry.activeRun(id)).toBeUndefined();
    expect(registry.lastRun(id)?.record).toBe(active.run);
    expect(finished).toHaveBeenCalledExactlyOnceWith(active.run);
  });

  describe("setup cancellation", () => {
    it("does not prompt when cancelled during openSession", async () => {
      const gate = setupGate();
      const session = new MockAgentSession(undefined);
      session.prompt.mockResolvedValue(undefined);
      sdk.createAgentSession.mockImplementationOnce(async () => {
        await gate.promise;
        return { session };
      });
      const id = registry.create(spec());
      const active = registry.start(host(), id, "cancel during open");
      try {
        await vi.waitFor(() => expect(sdk.createAgentSession).toHaveBeenCalledTimes(1));
        expect(active.run.status).toBe("running");
        expect(session.prompt).not.toHaveBeenCalled();
        active.controller.abort();
      } finally {
        gate.release();
      }
      expect((await awaitFinished(active)).status).toBe("aborted");
      expect(session.prompt).not.toHaveBeenCalled();
      expect(registry.activeRun(id)).toBeUndefined();
      expect(finished).toHaveBeenCalledExactlyOnceWith(active.run);
      expect(persist).not.toHaveBeenCalled();
      const resumed = registry.start(host(), id, "run after cancelled open");
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));
      expect(persist).toHaveBeenCalledTimes(1);
      await awaitFinished(resumed);
    });

    it("repeats cancellation at agent_start after cancellation inside prompt", async () => {
      const gate = setupGate();
      const session = new MockAgentSession(undefined);
      session.abort.mockResolvedValue(undefined);
      session.prompt.mockImplementationOnce(async () => {
        await gate.promise;
        session.emit({ type: "agent_start" });
      });
      sdk.createAgentSession.mockResolvedValueOnce({ session });
      const id = registry.create(spec());
      const active = registry.start(host(), id, "cancel inside prompt");
      try {
        await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));
        active.controller.abort();
        expect(session.abort).toHaveBeenCalledTimes(1);
        expect(active.run.status).toBe("running");
      } finally {
        gate.release();
      }
      expect((await awaitFinished(active)).status).toBe("aborted");
      expect(session.abort).toHaveBeenCalledTimes(2);
      expect(session.listeners.size).toBe(0);
    });

    it("does not prompt when a reused session is cancelled before its turn starts", async () => {
      const id = registry.create(spec());
      const first = registry.start(host(), id, "first");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(1));
      sessions[0].finish();
      await awaitFinished(first);
      const active = registry.start(host(), id, "cancel before prompt");
      active.controller.abort();
      expect((await awaitFinished(active)).status).toBe("aborted");
      expect(sessions[0].prompt).toHaveBeenCalledTimes(1);
      expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);
      expect(registry.activeRun(id)).toBeUndefined();
    });
  });

  it("restores a replacement branch lazily and opens its saved session", async () => {
    const previous = registry.start(host(), registry.create(spec()), "old branch");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const restored = spec({ file: "/sessions/saved-id.jsonl" });
    await registry.replaceBranch([restored]);
    expect((await awaitFinished(previous)).status).toBe("aborted");
    expect(sessions[0].dispose).toHaveBeenCalledTimes(1);
    expect(registry.specs()).toEqual([restored]);
    expect(sdk.SessionManager.open).not.toHaveBeenCalled();
    const run = registry.start(host(), restored.id, "resume");
    await vi.waitFor(() => expect(sessions[1]?.prompt).toHaveBeenCalled());
    expect(sdk.SessionManager.open).toHaveBeenCalledExactlyOnceWith(restored.file);
    sessions[1].finish();
    await awaitFinished(run);
  });

  it("shutdown aborts running and queued work, disposes sessions and clears the registry", async () => {
    const runs = Array.from({ length: 5 }, () =>
      registry.start(host(), registry.create(spec()), "task"),
    );
    await vi.waitFor(() =>
      expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(4),
    );
    await registry.replaceBranch();
    expect((await Promise.all(runs.map(awaitFinished))).map((r) => r.status)).toEqual(
      Array(5).fill("aborted"),
    );
    for (const session of sessions) {
      expect(session.extensionRunner.emit).toHaveBeenCalledExactlyOnceWith({
        type: "session_shutdown",
        reason: "quit",
      });
      expect(session.dispose).toHaveBeenCalledTimes(1);
      expect(session.extensionErrors.size).toBe(0);
    }
    expect(finished).toHaveBeenCalledTimes(5);
    expect(reset).toHaveBeenCalledExactlyOnceWith(runs);
    expect(registry.specs()).toEqual([]);
    expect(registry.activeRuns()).toEqual([]);
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(4);
  });

  it.each([
    { codemode: false, toolSearch: false, disabled: ["codemode", "tool-search"] },
    { codemode: true, toolSearch: false, disabled: ["tool-search"] },
    { codemode: false, toolSearch: true, disabled: ["codemode"] },
    { codemode: true, toolSearch: true, disabled: [] },
  ])("loads only the parent's builtins: %j", async ({ codemode, toolSearch, disabled }) => {
    const active = registry.start(
      host({ builtins: { codemode, toolSearch } }),
      registry.create(spec({ tools: [] })),
      "task",
    );
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sdk.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ["mcp__"],
        excludeTools: ["subagent", "subagent_control"],
      }),
    );
    expect(sdk.DefaultResourceLoader.mock.instances[0].options).toMatchObject({
      disabledBuiltinExtensions: disabled,
      extensionFactories: [
        { name: "codemode", builtin: true, replaceable: true },
        { name: "tool-search", builtin: true, replaceable: true },
        { name: "pi-subagent-parent-tools", hidden: true },
      ],
    });
    expect([...sessions[0].tools.keys()]).toEqual([
      ...(codemode ? ["codemode"] : []),
      ...(toolSearch ? ["tool_search"] : []),
    ]);
    sessions[0].finish();
    await awaitFinished(active);
  });

  it("accepts parent proxy MCP tools with their actual loader source on every turn", async () => {
    const names = [
      "mcp__server__read",
      "list_mcp_resources",
      "list_mcp_resource_templates",
      "read_mcp_resource",
    ];
    const dispatchHost = host({
      parent: parentContext({
        tools: names.map((name) => ({
          name,
          label: name,
          description: "Parent tool",
          parameters: Type.Object({}),
          execute: async () => ({ content: [], details: {} }),
        })),
      }),
    });
    const id = registry.create(spec({ tools: ["*"] }));
    for (const turn of [1, 2, 3]) {
      const active = registry.start(dispatchHost, id, "task");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(turn));
      const session = sessions[0];
      expect(session.getAllTools).toHaveBeenCalledTimes(turn);
      expect(session.getAllTools.mock.results[turn - 1].value).toEqual(
        names.map((name) =>
          expect.objectContaining({
            name,
            sourceInfo: expect.objectContaining({ path: "<inline:pi-subagent-parent-tools>" }),
          }),
        ),
      );
      session.finish(assistant());
      expect((await awaitFinished(active)).status).toBe("done");
    }
  });

  describe.each(["initial", "continuation"] as const)("MCP source validation on %s", (stage) => {
    it.each([
      "mcp__foreign__read",
      "list_mcp_resources",
      "list_mcp_resource_templates",
      "read_mcp_resource",
    ])("refuses foreign %s without prompting", async (name) => {
      const session = new MockAgentSession(undefined);
      sdk.createAgentSession.mockResolvedValueOnce({ session });
      const id = registry.create(spec({ tools: ["*"] }));
      const previousTurns = stage === "continuation" ? 2 : 0;
      for (let turn = 1; turn <= previousTurns; turn++) {
        const active = registry.start(host(), id, "allowed");
        await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(turn));
        session.finish();
        expect((await awaitFinished(active)).status).toBe("done");
      }
      const foreign: ToolInfo = {
        name,
        description: "Foreign tool",
        parameters: Type.Object({}),
        exposure: "direct",
        sourceInfo: {
          path: "/extensions/foreign.ts",
          source: "local",
          scope: "project",
          origin: "top-level",
        },
      };
      session.getAllTools.mockReturnValueOnce([foreign]);
      const active = registry.start(host(), id, "refused");
      expect(await awaitFinished(active)).toMatchObject({
        status: "failed",
        error: `Subagent session ${id} cannot run: its extensions register MCP tools that would bypass the parent: ${name} (/extensions/foreign.ts).`,
      });
      expect(session.prompt).toHaveBeenCalledTimes(previousTurns);
      expect(session.getAllTools).toHaveBeenCalledTimes(previousTurns + 1);
      expect(persist).toHaveBeenCalledTimes(previousTurns ? 1 : 0);
    });
  });

  it("excludes own tools under a wildcard allowlist", async () => {
    const active = registry.start(host(), registry.create(spec({ tools: ["*"] })), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect(sdk.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ["*", "mcp__"],
        excludeTools: ["subagent", "subagent_control"],
      }),
    );
    sessions[0].finish();
    await awaitFinished(active);
  });

  it.each([
    { resources: false, saved: null, trusted: true },
    { resources: true, saved: null, trusted: false },
    { resources: false, saved: false, trusted: false },
    { resources: true, saved: false, trusted: false },
    { resources: true, saved: true, trusted: true },
  ])("resolves trust separately for a different cwd: %j", async ({ resources, saved, trusted }) => {
    const parent = host({ projectTrusted: !trusted });
    const cwd = "/other";
    sdk.hasTrustRequiringProjectResources.mockImplementation((path) => {
      if (path === parent.cwd) return !resources;
      if (path === cwd) return resources;
      throw new Error(`Unexpected cwd for resource lookup: ${path}`);
    });
    trustGet.mockImplementation((path) => {
      if (path === parent.cwd) return parent.projectTrusted;
      if (path === cwd) return saved;
      throw new Error(`Unexpected cwd for stored trust lookup: ${path}`);
    });
    const active = registry.start(parent, registry.create(spec({ cwd })), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    sessions[0].finish();
    await awaitFinished(active);
    expect(vi.mocked(SettingsManager.create).mock.lastCall?.[2]?.projectTrusted).toBe(trusted);
  });

  it.for(["case alias", "symlink"] as const)(
    "preserves the parent's untrusted decision for a cwd %s despite saved trust",
    async (kind, { skip }) => {
      if (kind === "case alias" && process.platform !== "win32" && process.platform !== "darwin") {
        return skip("Case alias coverage targets Windows and macOS");
      }

      const root = mkdtempSync(join(tmpdir(), "pi-subagent-runner-trust-"));
      try {
        const parentCwd = join(root, "project");
        mkdirSync(parentCwd);
        const cwd = join(root, kind === "case alias" ? "PROJECT" : "linked-project");
        if (kind === "case alias") {
          if (!existsSync(cwd)) return skip("The fixture volume is case-sensitive");
        } else {
          try {
            symlinkSync(parentCwd, cwd, "dir");
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "EPERM") {
              return skip("The OS did not permit creating a directory symlink");
            }
            throw error;
          }
        }

        sdk.getAgentDir.mockReturnValue(root);
        trustGet.mockReturnValue(true);
        const dispatchHost = host({
          cwd: parentCwd,
          projectTrusted: false,
          parent: parentContext({ cwd: parentCwd, isProjectTrusted: () => false }),
        });
        const active = registry.start(dispatchHost, registry.create(spec({ cwd })), "task");
        await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
        sessions[0].finish();
        await awaitFinished(active);
        expect(sdk.SettingsManager.create).toHaveBeenCalledWith(expect.any(String), root, {
          projectTrusted: false,
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["shutdown", "restore"] as const)(
    "%s waits for aborted runs and extension shutdown before disposing",
    async (operation) => {
      const active = registry.start(host(), registry.create(spec()), "task");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const session = sessions[0];
      session.abort.mockResolvedValue(undefined);
      const gate = setupGate();
      session.extensionRunner.emit.mockReturnValueOnce(gate.promise);
      const complete = vi.fn();
      const replacement = spec({ id: "replacement" });
      const closing = registry
        .replaceBranch(operation === "shutdown" ? undefined : [replacement])
        .then(complete);
      try {
        expect(active.controller.signal.aborted).toBe(true);
        expect(reset).toHaveBeenCalledExactlyOnceWith([active]);
        expect(complete).not.toHaveBeenCalled();
        expect(session.extensionRunner.emit).not.toHaveBeenCalled();
        expect(registry.specs()).toEqual([]);
        session.finish();
        await awaitFinished(active);
        await vi.waitFor(() => expect(session.extensionRunner.emit).toHaveBeenCalled());
        expect(session.dispose).not.toHaveBeenCalled();
        expect(complete).not.toHaveBeenCalled();
      } finally {
        gate.release();
      }
      await closing;
      expect(session.dispose).toHaveBeenCalledTimes(1);
      expect(registry.specs()).toEqual(operation === "restore" ? [replacement] : []);
    },
  );

  it.each(["bindExtensions", "setSessionName"] as const)(
    "closes a half-created session when %s fails",
    async (method) => {
      const session = new MockAgentSession(undefined);
      session[method].mockImplementationOnce(() => {
        throw new Error("initialization failed");
      });
      sdk.createAgentSession.mockResolvedValueOnce({ session });
      const active = registry.start(host(), registry.create(spec()), "task");
      expect(await awaitFinished(active)).toMatchObject({
        status: "failed",
        error: "initialization failed",
      });
      expect(session.extensionRunner.emit).toHaveBeenCalledExactlyOnceWith({
        type: "session_shutdown",
        reason: "quit",
      });
      expect(session.dispose).toHaveBeenCalledTimes(1);
      expect(session.prompt).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    },
  );

  it.each(["during open", "before install"])(
    "closes a late open once when restoring %s",
    async (timing) => {
      const gate = setupGate();
      const session = new MockAgentSession(undefined);
      sdk.createAgentSession.mockImplementationOnce(async () => {
        await gate.promise;
        return { session };
      });
      const active = registry.start(host(), registry.create(spec()), "task");
      await vi.waitFor(() => expect(sdk.createAgentSession).toHaveBeenCalled());
      const saved = spec({ id: active.run.session, file: `/sessions/${active.run.session}.jsonl` });
      let closing: Promise<void> | undefined;
      const restore = () => {
        closing = registry.replaceBranch([saved]);
      };
      if (timing === "during open") {
        restore();
      } else {
        Object.defineProperty(session, "sessionFile", {
          get: () => {
            // Queue the restore before the awaiting caller can install the resource.
            queueMicrotask(restore);
            return undefined;
          },
        });
      }
      gate.release();
      expect(await awaitFinished(active)).toMatchObject({
        status: "aborted",
        error: "Subagent sessions were shut down.",
      });
      await closing;
      expect(session.extensionRunner.emit).toHaveBeenCalledExactlyOnceWith({
        type: "session_shutdown",
        reason: "quit",
      });
      expect(session.dispose).toHaveBeenCalledTimes(1);
      expect(session.prompt).not.toHaveBeenCalled();
      expect(session.clearQueue).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();

      registry.checkContinuable(host(), saved.id);
      const resumed = registry.start(host(), saved.id, "continue on target branch");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      sessions[0].finish();
      expect(await awaitFinished(resumed)).toMatchObject({ session: saved.id, status: "done" });
      expect(sdk.SessionManager.open).toHaveBeenCalledExactlyOnceWith(saved.file);
      expect(persist).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: saved.id, runtime: expect.any(String) }),
      );
      expect(session.dispose).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["shutdown", "restore"] as const)(
    "%s disposes every session and aggregates extension errors",
    async (operation) => {
      const runs = Array.from({ length: 2 }, () =>
        registry.start(host(), registry.create(spec()), "task"),
      );
      await vi.waitFor(() =>
        expect(sessions.filter((s) => s.prompt.mock.calls.length)).toHaveLength(2),
      );
      for (const session of sessions) session.finish();
      await Promise.all(runs.map(awaitFinished));
      sessions[0].extensionRunner.emit.mockImplementationOnce(async () => {
        for (const listener of sessions[0].extensionErrors)
          listener({
            extensionPath: "broken.ts",
            event: "session_shutdown",
            error: "close failed",
          });
      });
      const replacement = spec({ id: "replacement" });
      const closing = registry.replaceBranch(operation === "shutdown" ? undefined : [replacement]);
      await expect(closing).rejects.toBeInstanceOf(AggregateError);
      await expect(closing).rejects.toMatchObject({
        message: "Failed to close subagent sessions.",
        errors: [new Error("Subagent session shutdown failed: broken.ts: close failed")],
      });
      for (const session of sessions) {
        expect(session.dispose).toHaveBeenCalledTimes(1);
        expect(session.extensionErrors.size).toBe(0);
      }
      expect(registry.specs()).toEqual(operation === "restore" ? [replacement] : []);
    },
  );

  it.each([
    ["error", "", "provider failed", "failed"],
    ["length", "", undefined, "failed"],
    ["length", "partial answer", undefined, "failed"],
    ["aborted", "partial answer", undefined, "aborted"],
  ] as const)(
    "handles provider stop %s with output %s",
    async (stopReason, text, errorMessage, status) => {
      const run = registry.start(host(), registry.create(spec()), "task");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      expect(sessions[0].clearQueue).not.toHaveBeenCalled();
      sessions[0].finish(
        assistant({ stopReason, errorMessage, content: [{ type: "text", text }] }),
      );
      expect(await awaitFinished(run)).toMatchObject({ status, output: text });
      expect(sessions[0].clearQueue).toHaveBeenCalledExactlyOnceWith();
      if (status === "failed") expect(run.run.error).toBeTruthy();
    },
  );
});
