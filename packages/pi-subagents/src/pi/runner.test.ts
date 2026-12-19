import { waitFor } from "../setup.testing.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ResourceDiagnostic, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { SubagentError } from "./errors.ts";
import { WORKFLOW_SKILL } from "./names.ts";
import type { ActiveRun, RunRecord } from "./run.ts";
import type { Host } from "./session.ts";
import type { SubagentRegistry as Registry } from "./runner.ts";
const { resolveModel } = await import("./models.ts");
const { SubagentRegistry } = await import("./runner.ts");
import type { SessionSpec } from "./spec.ts";
import {
  assistant,
  host,
  model,
  modelRegistry,
  parentContext,
  spec,
  usage,
} from "../fixtures.testing.ts";
import { MockAgentSession, loaders, sdk, sessions, trustGet } from "../sdk-mock.testing.ts";

function setupGate() {
  // Promise executors run synchronously, so release is assigned before this function returns.
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const previousDir = process.env.PI_CODING_AGENT_DIR;
describe("resolveModel", () => {
  const unique = model();
  const shared = model("shared");
  const another = model("shared", "anthropic");
  const nested = model("vendor/model");
  const registry = modelRegistry([unique, shared, another, nested]);

  for (const [ref, expected] of [
    ["openai/shared", shared],
    ["anthropic/shared", another],
    ["unique", unique],
    ["openai/vendor/model", nested],
    ["vendor/model", nested],
  ] as const) {
    it(`resolves ${ref}`, () => {
      assert.equal(resolveModel(registry, ref), expected);
    });
  }

  it("rejects a catalogued qualified reference that is unavailable without consulting find", () => {
    const unavailable = model("unavailable");
    const registry = modelRegistry([unavailable, nested]);
    registry.getAvailable.mock.mockImplementation(() => [nested]);
    assert.throws(
      () => resolveModel(registry, "openai/unavailable"),
      /Unknown or unavailable model/,
    );
    assert.equal(resolveModel(registry, "vendor/model"), nested);
    assert.equal(registry.find.mock.callCount(), 0);
  });

  it("rejects an ambiguous bare id with provider choices", () => {
    assert.throws(
      () => resolveModel(registry, "shared"),
      /ambiguous.*openai\/shared.*anthropic\/shared/,
    );
  });

  for (const ref of ["missing", "missing/shared"]) {
    it(`rejects unknown model ${ref}`, () => {
      assert.throws(() => resolveModel(registry, ref), /Unknown or unavailable model/);
    });
  }
});

describe("SubagentRegistry", () => {
  let registry: Registry;
  const persist = mock.fn<(spec: SessionSpec) => void>(() => {});
  const changed = mock.fn<() => void>(() => {});
  const finished = mock.fn<(run: RunRecord) => void>(() => {});
  const reset = mock.fn<(retiring: readonly ActiveRun[]) => void>(() => {});

  function awaitFinished(active: ActiveRun): Promise<RunRecord> {
    return waitFor(() => {
      const call = finished.mock.calls.find(({ arguments: [run] }) => run === active.run);
      if (!call) throw new Error(`Run ${active.run.session} was not published`);
      return call.arguments[0];
    });
  }

  beforeEach(() => {
    for (const fn of [changed, persist, finished, reset]) fn.mock.resetCalls();
    registry = new SubagentRegistry(changed, persist, { finish: finished, reset });
  });
  afterEach(async () => {
    await registry.replaceBranch();
  });

  it("creates lazily and persists the session file when first opened", async () => {
    const { id: savedId, ...scope } = spec({ role: "Inspect only", agent: undefined });
    const id = registry.create(scope);
    assert.notEqual(id, savedId);
    assert.deepEqual(registry.specs(), [{ ...scope, id }]);
    assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    assert.equal(persist.mock.callCount(), 0);
    const active = registry.start(
      { ...host(), parentSessionFile: "/sessions/parent.jsonl" },
      id,
      "inspect",
    );
    assert.ok(!("excludeTools" in active.run));
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.deepEqual(
      sdk.SessionManager.create.mock.calls.map((call) => call.arguments),
      [
        [
          scope.cwd,
          "/sessions",
          {
            id,
            parentSession: "/sessions/parent.jsonl",
          },
        ],
      ],
    );
    const options = sdk.createAgentSession.mock.calls[0].arguments[0];
    assert.deepEqual(options?.tools, ["read", "mcp__"]);
    assert.deepEqual(options?.model, model());
    assert.equal(options?.thinkingLevel, "low");
    assert.deepEqual(loaders[0].options?.appendSystemPromptOverride?.(["base"]), [
      "base",
      "Inspect only",
    ]);
    assert.deepEqual(
      sessions[0].setSessionName.mock.calls.map((call) => call.arguments),
      [["scout"]],
    );
    assert.deepEqual(
      sessions[0].bindExtensions.mock.calls.map((call) => call.arguments),
      [[{}]],
    );
    assert.match(id, /^[0-9a-f]{8}$/);
    assert.equal(persist.mock.callCount(), 1);
    assert.equal(
      JSON.stringify(persist.mock.calls[0].arguments[0]),
      `{"name":"scout","cwd":"/workspace","tools":["read"],"model":"openai/unique","thinking":"low","role":"Inspect only","id":"${id}","file":"/sessions/${id}.jsonl","runtime":"4422240791a6a847c28ed388e049fc04f7580ce0e4f06068708caa3f734ac306"}`,
    );
    sessions[0].finish(assistant());
    assert.partialDeepStrictEqual(await awaitFinished(active), {
      status: "done",
      output: "Task complete",
      usage: { ...usage(), turns: 1, contextTokens: 100 },
    });
    assert.equal(sessions[0].listeners.size, 0);
    assert.equal(registry.lastRun(id)?.record, active.run);
    assert.equal(registry.activeRun(id), undefined);
    assert.deepEqual(
      finished.mock.calls.map((call) => call.arguments),
      [[active.run]],
    );
  });

  it("records the last run duration only after the run settles", async () => {
    const id = registry.create(spec());
    assert.equal(registry.lastRun(id)?.ranMs, undefined);
    const active = registry.start(host(), id, "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.equal(registry.lastRun(id)?.ranMs, undefined);
    sessions[0].finish();
    await awaitFinished(active);
    assert.equal(typeof registry.lastRun(id)?.ranMs, "number");
    assert.ok((registry.lastRun(id)?.ranMs ?? -1) >= 0);
  });

  describe("agent configuration", () => {
    let directory: string;
    let dispatchHost: Host;
    let sessionSpec: SessionSpec;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), "pi-subagent-runner-"));
      process.env.PI_CODING_AGENT_DIR = directory;
      sdk.getAgentDir.mock.mockImplementation(() => directory);
      dispatchHost = host({
        cwd: directory,
        parentSessionDir: directory,
        parent: parentContext({ cwd: directory }),
      });
      sessionSpec = spec({ cwd: directory });
    });

    afterEach(() => {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      rmSync(directory, { recursive: true, force: true });
    });

    for (const agent of [undefined, "saved-scout"]) {
      it(`copies agent=${agent} from the spec into each run`, async () => {
        const id = registry.create({ ...sessionSpec, agent });
        for (const turn of [1, 2]) {
          const active = registry.start(dispatchHost, id, "task");
          assert.equal(active.run.agent, agent);
          await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), turn));
          sessions[0].finish(assistant());
          assert.equal((await awaitFinished(active)).agent, agent);
        }
      });
    }

    for (const role of ["Inspect only", undefined, ""]) {
      it(`applies the defined role prompt: ${JSON.stringify(role)}`, async () => {
        const active = registry.start(
          dispatchHost,
          registry.create({ ...sessionSpec, role }),
          "task",
        );
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        const override = loaders[0].options?.appendSystemPromptOverride;
        if (!override) throw new Error("Missing appendSystemPromptOverride");
        const base = ["Base instructions", "Project instructions"];
        if (role === undefined) {
          assert.equal(override(base), base);
        } else {
          assert.deepEqual(override(base), [...base, role]);
          assert.deepEqual(override([]), [role]);
        }
        assert.deepEqual(base, ["Base instructions", "Project instructions"]);
        sessions[0].finish();
        await awaitFinished(active);
      });
    }

    it("removes only the workflow skill while preserving other skills and metadata", async () => {
      const active = registry.start(dispatchHost, registry.create(sessionSpec), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const override = loaders[0].options?.skillsOverride;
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
      assert.deepEqual(result, { skills: [skills[0], skills[2]], diagnostics });
      assert.equal(result.skills[0], skills[0]);
      assert.equal(result.skills[1], skills[2]);
      assert.equal(result.diagnostics, diagnostics);
      assert.deepEqual(base.skills, skills);
      assert.equal(base.skills.length, 3);
      assert.deepEqual(override({ skills: [], diagnostics }), { skills: [], diagnostics });
      sessions[0].finish();
      await awaitFinished(active);
    });

    it("does not register or allow the removed memory tool", async () => {
      const id = registry.create({ ...sessionSpec, agent: "saved-scout" });
      const active = registry.start(dispatchHost, id, "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const options = sdk.createAgentSession.mock.calls[0].arguments[0];
      assert.deepEqual(options?.tools, ["read", "mcp__"]);
      assert.equal(loaders[0].tools.has("agent_memory"), false);
      assert.equal(sessions[0].tools.has("agent_memory"), false);
      sessions[0].finish();
      await awaitFinished(active);
    });
  });

  it("starts without queued steering or tool activity", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    assert.deepEqual(active.steering, []);
    assert.deepEqual(active.tools, new Map());
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.equal(sessions[0].steer.mock.callCount(), 0);
    sessions[0].finish();
    await awaitFinished(active);
  });

  it("steers a live session through the SDK without buffering", async () => {
    const id = registry.create(spec());
    const active = registry.start(host(), id, "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const session = sessions[0];
    await registry.steer([id], "Focus on the tests");
    assert.deepEqual(
      session.steer.mock.calls.map((call) => call.arguments),
      [
        [
          "Focus on the tests",
          undefined,
          {
            source: "extension",
          },
        ],
      ],
    );
    assert.deepEqual(active.steering, []);
    session.finish();
    await awaitFinished(active);
    await assert.rejects(
      registry.steer([id], "Too late"),
      new SubagentError(
        "NO_RUNNING_SUBAGENTS",
        `Not running: ${id}. Continue a finished session with subagent.`,
        {
          skipped: [id],
        },
      ),
    );
  });

  for (const outcome of ["finishes", "is stopped"] as const) {
    it(`reports partial steering delivery when a target ${outcome} during its input hook`, async () => {
      const id = registry.create(spec());
      const otherId = registry.create(spec());
      const active = registry.start(host(), id, "first task");
      const other = registry.start(host(), otherId, "second task");
      await waitFor(() => {
        assert.ok(
          sessions[0]?.prompt.mock.calls.some(
            ({ arguments: args }) => args[0] === "first task" && args[1] != null,
          ),
        );
        assert.ok(
          sessions[1]?.prompt.mock.calls.some(
            ({ arguments: args }) => args[0] === "second task" && args[1] != null,
          ),
        );
      });
      const gate = setupGate();
      sessions[0].steer.mock.mockImplementationOnce(async () => {
        await gate.promise;
        return "queued";
      });
      const delivery = registry.steer([id, otherId], "Review the result").then((value) => {
        assert.deepEqual(value.steered, [other.run]);
        assert.deepEqual(
          value.skipped.map(({ id }) => id),
          [id],
        );
        assert.deepEqual(value.failures, []);
      });
      try {
        await waitFor(() => assert.equal(sessions[0].steer.mock.callCount(), 1));
        if (outcome === "finishes") {
          sessions[0].finish();
          await waitFor(() => assert.equal(active.run.status, "done"));
        } else {
          sessions[0].abort.mock.mockImplementationOnce(async () => undefined);
          active.controller.abort();
          assert.equal(sessions[0].abort.mock.callCount(), 1);
          assert.equal(active.run.status, "running");
        }
        gate.release();
        await delivery;
        assert.deepEqual(
          sessions[1].steer.mock.calls.map((call) => call.arguments),
          [
            [
              "Review the result",
              undefined,
              {
                source: "extension",
              },
            ],
          ],
        );
      } finally {
        gate.release();
        if (outcome === "is stopped") sessions[0].finish();
        sessions[1].finish();
      }
      await Promise.all([awaitFinished(active), awaitFinished(other)]);
    });
  }

  it("delivers buffered steering in order and awaits it before prompting", async () => {
    const opening = setupGate();
    const steering = setupGate();
    const session = new MockAgentSession(undefined);
    let steersAtPrompt = 0;
    session.prompt.mock.mockImplementation(async () => {
      steersAtPrompt = session.steer.mock.callCount();
    });
    session.steer.mock.mockImplementationOnce(async () => {
      await steering.promise;
      return "queued";
    });
    sdk.createAgentSession.mock.mockImplementationOnce(async () => {
      await opening.promise;
      return { session };
    });
    const id = registry.create(spec());
    const active = registry.start(host(), id, "task");
    try {
      await waitFor(() => assert.equal(sdk.createAgentSession.mock.callCount(), 1));
      await registry.steer([id], "First instruction");
      await registry.steer([id], "Second instruction");
      assert.deepEqual(active.steering, ["First instruction", "Second instruction"]);
      assert.equal(session.steer.mock.callCount(), 0);
      assert.equal(session.prompt.mock.callCount(), 0);
      opening.release();
      await waitFor(() => assert.equal(session.steer.mock.callCount(), 1));
      assert.deepEqual(session.steer.mock.calls[0].arguments, [
        "First instruction",
        undefined,
        {
          source: "extension",
        },
      ]);
      assert.equal(session.prompt.mock.callCount(), 0);
      steering.release();
      assert.equal((await awaitFinished(active)).status, "done");
      assert.equal(session.steer.mock.callCount(), 2);
      assert.deepEqual(session.steer.mock.calls[1].arguments, [
        "Second instruction",
        undefined,
        {
          source: "extension",
        },
      ]);
      assert.deepEqual(
        session.prompt.mock.calls.map((call) => call.arguments),
        [
          [
            "task",
            {
              expandPromptTemplates: false,
              source: "extension",
            },
          ],
        ],
      );
      assert.equal(steersAtPrompt, 2);
      assert.deepEqual(active.steering, []);
    } finally {
      opening.release();
      steering.release();
    }
  });

  it("steers a queued continuation before it starts, without sending twice", async () => {
    const id = registry.create(spec());
    const first = registry.start(host(), id, "first");
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    const session = sessions[0];
    session.finish();
    await awaitFinished(first);
    const occupied = Array.from({ length: 4 }, () =>
      registry.start(host(), registry.create(spec()), "occupy"),
    );
    await waitFor(() => assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 5));
    const continuation = registry.start(host(), id, "continue");
    assert.equal(continuation.run.status, "queued");
    await registry.steer([id], "Review the result");
    assert.deepEqual(
      session.steer.mock.calls.map((call) => call.arguments),
      [
        [
          "Review the result",
          undefined,
          {
            source: "extension",
          },
        ],
      ],
    );
    assert.deepEqual(continuation.steering, []);
    assert.equal(continuation.run.status, "queued");
    assert.equal(session.prompt.mock.callCount(), 1);
    sessions[1].finish();
    await awaitFinished(occupied[0]);
    await waitFor(() => assert.equal(session.prompt.mock.callCount(), 2));
    session.finish();
    assert.equal((await awaitFinished(continuation)).status, "done");
    assert.equal(session.steer.mock.callCount(), 1);
    assert.deepEqual(continuation.steering, []);
    for (const blocker of sessions.slice(2)) blocker.finish();
    await Promise.all(occupied.map(awaitFinished));
  });

  it("rejects steering unknown and idle sessions", async () => {
    await assert.rejects(
      registry.steer(["missing"], "instruction"),
      new SubagentError("UNKNOWN_SESSION", 'Unknown subagent session "missing".', {
        session: "missing",
      }),
    );
    const id = registry.create(spec());
    await assert.rejects(
      registry.steer([id], "instruction"),
      new SubagentError(
        "NO_RUNNING_SUBAGENTS",
        `Not running: ${id}. Continue a finished session with subagent.`,
        {
          skipped: [id],
        },
      ),
    );
    assert.equal(sdk.createAgentSession.mock.callCount(), 0);
  });

  it("keeps a finishing session unavailable until rejected steering has settled", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const gate = setupGate();
    sessions[0].steer.mock.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error("Steering refused");
    });
    const rejected = registry.steer([active.run.session], "instruction").then((value) =>
      assert.deepEqual(value, {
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
      }),
    );
    try {
      sessions[0].finish();
      await waitFor(() => assert.equal(active.run.status, "done"));
      assert.throws(() => registry.checkContinuable(host(), active.run.session), /already running/);
      await assert.rejects(registry.steer([active.run.session], "too late"), /Not running/);
      assert.equal(sessions[0].clearQueue.mock.callCount(), 0);
    } finally {
      gate.release();
    }
    await rejected;
    assert.equal((await awaitFinished(active)).status, "done");
    assert.deepEqual(
      sessions[0].clearQueue.mock.calls.map((call) => call.arguments),
      [[]],
    );
    assert.doesNotThrow(() => registry.checkContinuable(host(), active.run.session));
  });

  it("waits for in-flight steering before shutdown disposes the session", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const gate = setupGate();
    sessions[0].steer.mock.mockImplementationOnce(async () => {
      await gate.promise;
      return "queued";
    });
    const sending = Promise.allSettled([registry.steer([active.run.session], "instruction")]);
    const shutdownFinished = mock.fn();
    let closing: Promise<void> | undefined;
    try {
      await waitFor(() => assert.equal(sessions[0].steer.mock.callCount(), 1));
      closing = registry.replaceBranch().then(shutdownFinished);
      await waitFor(() => assert.equal(active.run.status, "aborted"));
      assert.equal(shutdownFinished.mock.callCount(), 0);
      assert.equal(sessions[0].dispose.mock.callCount(), 0);
    } finally {
      gate.release();
      await Promise.all([sending, closing]);
    }
    assert.deepEqual(
      sessions[0].clearQueue.mock.calls.map((call) => call.arguments),
      [[]],
    );
    assert.deepEqual(
      sessions[0].dispose.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("initializes the last event time from the start while the session is still opening", async () => {
    const opening = setupGate();
    const session = new MockAgentSession(undefined);
    session.prompt.mock.mockImplementation(async () => {});
    sdk.createAgentSession.mock.mockImplementationOnce(async () => {
      await opening.promise;
      return { session };
    });
    const active = registry.start(host(), registry.create(spec()), "task");
    try {
      await waitFor(() => assert.equal(sdk.createAgentSession.mock.callCount(), 1));
      assert.equal(active.run.status, "running");
      assert.equal(typeof active.run.startedAt, "number");
      assert.equal(active.lastEventAt, active.run.startedAt);
      assert.equal(session.subscribe.mock.callCount(), 0);
      assert.equal(session.prompt.mock.callCount(), 0);
    } finally {
      opening.release();
      await awaitFinished(active);
    }
  });

  it("refreshes the last event time on successive session events", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const session = sessions[0];
    const now = mock.method(Date, "now", () => 1000);
    try {
      assert.equal(active.lastEventAt, active.run.startedAt);
      session.emit({ type: "agent_start" });
      assert.equal(active.lastEventAt, 1000);

      now.mock.mockImplementation(() => 2000);
      assert.equal(active.lastEventAt, 1000);
      session.emit({ type: "message_end", message: assistant() });
      assert.equal(active.lastEventAt, 2000);

      session.finish();
      await awaitFinished(active);
    } finally {
      now.mock.restore();
    }
  });

  for (const isError of [false, true]) {
    it(`records tool progress and call IDs with isError=${isError}`, async () => {
      const active = registry.start(host(), registry.create(spec()), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const session = sessions[0];
      const now = mock.method(Date, "now", () => 1000);
      try {
        session.emit({
          type: "message_end",
          message: assistant({
            content: [
              { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
            ],
          }),
        });
        assert.deepEqual(active.run.items, [
          { type: "toolCall", id: "call-1", name: "read", args: { path: "README.md" } },
        ]);
        session.emit({
          type: "tool_execution_start",
          toolCallId: "call-1",
          toolName: "read",
          args: { path: "README.md" },
        });
        assert.deepEqual(active.tools, new Map([["call-1", { startedAt: 1000, output: "" }]]));
        now.mock.mockImplementation(() => 1500);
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
        assert.deepEqual(active.tools.get("call-1"), {
          startedAt: 1000,
          output: "  First\nSecond",
        });
        now.mock.mockImplementation(() => 2000);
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
        assert.deepEqual(active.tools.get("call-1"), {
          startedAt: 1000,
          endedAt: 2000,
          isError,
          output: "Final\nResult  ",
        });
        session.finish();
        await awaitFinished(active);
      } finally {
        now.mock.restore();
      }
    });
  }

  for (const stage of ["partial", "final"]) {
    it(`retains the last Unicode code points of joined ${stage} tool output`, async () => {
      const active = registry.start(host(), registry.create(spec()), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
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
      assert.equal(active.tools.get("call-1")?.output, `${retained}${suffix}`);
      session.finish();
      await awaitFinished(active);
    });
  }

  it("keeps the joined assistant text when the final assistant message only calls a tool", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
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
    assert.partialDeepStrictEqual(await awaitFinished(active), {
      status: "done",
      output: "First\nSecond",
    });
  });

  it("fails when the output limit is reached with only whitespace", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].finish(
      assistant({ stopReason: "length", content: [{ type: "text", text: " \t\n " }] }),
    );
    assert.partialDeepStrictEqual(await awaitFinished(active), {
      status: "failed",
      output: "",
      error: "The output token limit cut the reply short.",
    });
  });

  for (const stopReason of ["stop", "error"] as const) {
    it(`keeps event output and final ${stopReason} status after compaction shortens history`, async () => {
      const id = registry.create(spec());
      const first = registry.start(host(), id, "old turn");
      await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
      const session = sessions[0];
      session.finish(assistant({ content: [{ type: "text", text: "Old output" }] }));
      await awaitFinished(first);
      const active = registry.start(host(), id, "new turn");
      await waitFor(() => assert.equal(session.prompt.mock.callCount(), 2));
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
      assert.equal(session.messages.length, 1);
      session.finish();
      assert.partialDeepStrictEqual(await awaitFinished(active), {
        status: stopReason === "error" ? "failed" : "done",
        output: "New output",
        usage: { ...usage(2), turns: 2, contextTokens: stopReason === "error" ? 0 : 100 },
      });
      if (stopReason === "error") assert.equal(active.run.error, "provider failed");
      assert.equal(session.listeners.size, 0);
    });
  }

  it("records assistant text and context when the provider sends partial usage", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    // Pi forwards provider usage even when it omits fields required by the SDK type.
    assert.doesNotThrow(() =>
      sessions[0].finish(assistant({ usage: { input: 10, output: 20, totalTokens: 30 } as Usage })),
    );
    assert.partialDeepStrictEqual(await awaitFinished(active), {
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
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const session = sessions[0];
    session.emit({ type: "message_end", message: assistant() });
    const failed = assistant({
      stopReason: "error",
      errorMessage: "provider failed",
      content: [{ type: "text", text: "Partial output" }],
      model: "reported-model",
    });
    Reflect.deleteProperty(failed, "usage");
    assert.doesNotThrow(() => session.finish(failed));
    assert.partialDeepStrictEqual(await awaitFinished(active), {
      status: "failed",
      error: "provider failed",
      output: "Partial output",
      model: "openai/reported-model",
      usage: { ...usage(), turns: 2, contextTokens: 100 },
    });
  });

  it("adds partial tool usage without counting the tool as an assistant turn", async () => {
    const active = registry.start(host(), registry.create(spec()), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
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
    assert.deepEqual((await awaitFinished(active)).usage, {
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
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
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
    assert.deepEqual((await awaitFinished(active)).usage, {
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
    const id = registry.create(spec({ ...scope, model: "openai/unique", thinking: "high" }));
    const active = registry.start(host(), id, "track model");
    assert.partialDeepStrictEqual(active.run, {
      ...scope,
      status: "queued",
      model: "openai/unique",
      thinking: "high",
    });
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.partialDeepStrictEqual(active.run, {
      ...scope,
      status: "running",
      model: "openai/unique",
      thinking: "high",
    });

    sessions[0].emit({
      type: "message_end",
      message: assistant({ provider: "anthropic", model: "first-model" }),
    });
    assert.partialDeepStrictEqual(active.run, { model: "anthropic/first-model", thinking: "high" });

    sessions[0].finish(assistant({ provider: "openai", model: "second-model", usage: usage(2) }));
    assert.partialDeepStrictEqual(await awaitFinished(active), {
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
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    sessions[0].finish(assistant());
    await awaitFinished(first);
    const original = structuredClone(registry.specs()[0]);
    assert.doesNotThrow(() => registry.checkContinuable(host(), id));
    const second = registry.start(host(), id, "second");
    await waitFor(() => assert.equal(sessions[0].prompt.mock.callCount(), 2));
    assert.equal(sdk.createAgentSession.mock.callCount(), 1);
    assert.deepEqual(
      sdk.SessionManager.inMemory.mock.calls.map((call) => call.arguments),
      [[spec().cwd, { id }]],
    );
    assert.equal(sessions[0].setThinkingLevel.mock.callCount(), 0);
    assert.equal(sessions[0].setActiveToolsByName.mock.callCount(), 0);
    assert.equal(sessions[0].setModel.mock.callCount(), 0);
    sessions[0].finish(assistant({ content: [{ type: "text", text: "Second result" }] }));
    assert.partialDeepStrictEqual(await awaitFinished(second), {
      output: "Second result",
      usage: { ...usage(), turns: 1 },
    });
    assert.equal(persist.mock.callCount(), 1);
    assert.deepEqual(registry.specs(), [original]);
  });

  for (const overrides of [
    { builtins: { codemode: true, toolSearch: false } },
    { builtins: { codemode: false, toolSearch: true } },
    { projectTrusted: false },
  ] satisfies Partial<Host>[]) {
    it(`refuses continuation after runtime settings change: ${JSON.stringify(overrides)}`, async () => {
      const id = registry.create(spec());
      const active = registry.start(host(), id, "first");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish();
      await awaitFinished(active);
      assert.doesNotThrow(() => registry.checkContinuable(host(), id));
      assert.throws(() => registry.checkContinuable(host(overrides), id), {
        message: `Subagent session ${id} was created under settings that have changed since (built-in extensions or project trust); start a new session.`,
      });
      assert.equal(sdk.hasTrustRequiringProjectResources.mock.callCount(), 0);
    });
  }

  it("accepts unopened and legacy sessions without a runtime digest", async () => {
    const id = registry.create(spec());
    assert.doesNotThrow(() => registry.checkContinuable(host(), id));
    await registry.replaceBranch([spec({ file: "/sessions/saved-id.jsonl" })]);
    assert.doesNotThrow(() => registry.checkContinuable(host(), "saved-id"));
    assert.throws(() => registry.checkContinuable(host(), "missing"), {
      message: 'Unknown subagent session "missing".',
    });
    assert.equal(persist.mock.callCount(), 0);
  });

  for (const row of [{ excludeTools: [] }, { excludeTools: ["write"] }]) {
    it(`checks archived exclusions ${JSON.stringify(row.excludeTools)}`, async () => {
      const { excludeTools } = row;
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
        assert.throws(() => registry.checkContinuable(host(), legacy.id));
        assert.equal(sdk.SessionManager.open.mock.callCount(), 0);
        assert.equal(sdk.createAgentSession.mock.callCount(), 0);
        return;
      }
      assert.doesNotThrow(() => registry.checkContinuable(host(), legacy.id));
      const active = registry.start(host(), legacy.id, "resume");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assert.deepEqual(
        sdk.SessionManager.open.mock.calls.map((call) => call.arguments),
        [[legacy.file]],
      );
      const options = sdk.createAgentSession.mock.calls[0].arguments[0];
      assert.deepEqual(options?.tools, oldRuntime.tools);
      assert.deepEqual(options?.excludeTools, oldRuntime.excludeTools);
      assert.equal(persist.mock.callCount(), 0);
      sessions[0].finish();
      await awaitFinished(active);
    });
  }

  it("reopens a persisted session after restore without persisting again", async () => {
    const dispatchHost = host({ parentSessionFile: "/sessions/parent.jsonl" });
    const id = registry.create(spec());
    const first = registry.start(dispatchHost, id, "first");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    sessions[0].finish();
    await awaitFinished(first);
    const saved = structuredClone(registry.specs()[0]);
    await registry.replaceBranch([saved]);
    assert.doesNotThrow(() => registry.checkContinuable(dispatchHost, saved.id));
    const next = registry.start(dispatchHost, saved.id, "resume");
    await waitFor(() => assert.ok(sessions[1]?.prompt.mock.callCount()));
    assert.deepEqual(
      sdk.SessionManager.open.mock.calls.map((call) => call.arguments),
      [[saved.file]],
    );
    assert.equal(sdk.createAgentSession.mock.callCount(), 2);
    assert.equal(persist.mock.callCount(), 1);
    sessions[1].finish();
    await awaitFinished(next);
  });

  it("does not reinterpret a restored model reference as another provider's bare id", async () => {
    const saved = spec({ file: "/sessions/saved-id.jsonl", model: "other/model" });
    const available = model("other/model", "alt");
    const models = modelRegistry([available]);
    assert.equal(resolveModel(models, "other/model"), available);

    await registry.replaceBranch([saved]);
    const resumed = registry.start(host({ modelRegistry: models }), saved.id, "resume");
    assert.partialDeepStrictEqual(await awaitFinished(resumed), {
      status: "failed",
      model: saved.model,
      errorCode: "UNKNOWN_MODEL",
    });
    assert.equal(sdk.createAgentSession.mock.callCount(), 0);
    assert.equal(sessions.length, 0);
  });

  it("rejects a second start while the same session is active", async () => {
    const id = registry.create(spec());
    const active = registry.start(host(), id, "first");
    assert.throws(() => registry.start(host(), id, "duplicate"), /already running/);
    assert.throws(() => registry.checkContinuable(host(), id), /already running/);
    await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
    assert.throws(() => registry.start(host(), id, "duplicate"), /already running/);
    assert.equal(registry.activeRun(id), active);
    sessions[0].finish();
    await awaitFinished(active);
  });

  it("limits runs to four and grants queued runs in FIFO order", async () => {
    const now = mock.method(Date, "now", () => 1000);
    try {
      const runs = Array.from({ length: 7 }, (_, i) =>
        registry.start(host(), registry.create(spec()), `task-${i}`),
      );
      for (const active of runs) assert.ok(!("startedAt" in active.run));
      await waitFor(() =>
        assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 4),
      );
      assert.deepEqual(
        runs.slice(0, 4).map((active) => active.run.startedAt),
        [1000, 1000, 1000, 1000],
      );
      for (const active of runs.slice(4)) assert.ok(!("startedAt" in active.run));
      assert.deepEqual(
        runs.map((a) => a.run.status),
        ["running", "running", "running", "running", "queued", "queued", "queued"],
      );
      runs[5].controller.abort();
      assert.equal((await awaitFinished(runs[5])).status, "aborted");
      assert.ok(!("startedAt" in runs[5].run));
      assert.deepEqual(registry.lastRun(runs[5].run.session), {
        record: runs[5].run,
        ranMs: undefined,
      });
      assert.equal(registry.activeRun(runs[5].run.session), undefined);
      assert.equal(sdk.createAgentSession.mock.callCount(), 4);
      now.mock.mockImplementation(() => 2000);
      sessions[2].finish();
      await awaitFinished(runs[2]);
      assert.equal(registry.lastRun(runs[2].run.session)?.ranMs, 1000);
      await waitFor(() =>
        assert.ok(
          sessions[4]?.prompt.mock.calls.some(
            ({ arguments: args }) => args[0] === "task-4" && args[1] != null,
          ),
        ),
      );
      assert.equal(runs[4].run.startedAt, 2000);
      assert.equal(runs[6].run.status, "queued");
      assert.ok(!("startedAt" in runs[6].run));
      now.mock.mockImplementation(() => 3000);
      sessions[0].finish();
      await awaitFinished(runs[0]);
      await waitFor(() =>
        assert.ok(
          sessions[5]?.prompt.mock.calls.some(
            ({ arguments: args }) => args[0] === "task-6" && args[1] != null,
          ),
        ),
      );
      assert.equal(runs[6].run.startedAt, 3000);
      assert.deepEqual(
        sessions.flatMap((s) => s.prompt.mock.calls.map(({ arguments: [task] }) => task)),
        ["task-0", "task-1", "task-2", "task-3", "task-4", "task-6"],
      );
      for (const i of [1, 3, 4, 5]) sessions[i].finish();
      await Promise.all(runs.map(awaitFinished));
      assert.equal(finished.mock.callCount(), 7);
      assert.deepEqual(registry.activeRuns(), []);
    } finally {
      now.mock.restore();
    }
  });

  it("holds publication while a terminal run has a pending input hook", async () => {
    const id = registry.create(spec());
    const active = registry.start(host(), id, "work");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const gate = setupGate();
    sessions[0].steer.mock.mockImplementationOnce(async () => {
      await gate.promise;
      return "queued";
    });
    const steering = assert.rejects(registry.steer([id], "late input"), {
      message: `Not running: ${id}. Continue a finished session with subagent.`,
    });
    try {
      await waitFor(() => assert.equal(sessions[0].steer.mock.callCount(), 1));
      sessions[0].finish(assistant());
      await waitFor(() => assert.equal(active.run.status, "done"));
      assert.equal(registry.activeRun(id), active);
      assert.equal(finished.mock.callCount(), 0);
    } finally {
      gate.release();
    }
    await steering;
    assert.partialDeepStrictEqual(await awaitFinished(active), { status: "done" });
    assert.equal(registry.activeRun(id), undefined);
    assert.equal(registry.lastRun(id)?.record, active.run);
    assert.deepEqual(
      finished.mock.calls.map((call) => call.arguments),
      [[active.run]],
    );
  });

  describe("setup cancellation", () => {
    it("does not prompt when cancelled during openSession", async () => {
      const gate = setupGate();
      const session = new MockAgentSession(undefined);
      session.prompt.mock.mockImplementation(async () => {});
      sdk.createAgentSession.mock.mockImplementationOnce(async () => {
        await gate.promise;
        return { session };
      });
      const id = registry.create(spec());
      const active = registry.start(host(), id, "cancel during open");
      try {
        await waitFor(() => assert.equal(sdk.createAgentSession.mock.callCount(), 1));
        assert.equal(active.run.status, "running");
        assert.equal(session.prompt.mock.callCount(), 0);
        active.controller.abort();
      } finally {
        gate.release();
      }
      assert.equal((await awaitFinished(active)).status, "aborted");
      assert.equal(session.prompt.mock.callCount(), 0);
      assert.equal(registry.activeRun(id), undefined);
      assert.deepEqual(
        finished.mock.calls.map((call) => call.arguments),
        [[active.run]],
      );
      assert.equal(persist.mock.callCount(), 0);
      const resumed = registry.start(host(), id, "run after cancelled open");
      await waitFor(() => assert.equal(session.prompt.mock.callCount(), 1));
      assert.equal(persist.mock.callCount(), 1);
      await awaitFinished(resumed);
    });

    it("repeats cancellation at agent_start after cancellation inside prompt", async () => {
      const gate = setupGate();
      const session = new MockAgentSession(undefined);
      session.abort.mock.mockImplementation(async () => {});
      session.prompt.mock.mockImplementationOnce(async () => {
        await gate.promise;
        session.emit({ type: "agent_start" });
      });
      sdk.createAgentSession.mock.mockImplementationOnce(async () => ({ session }));
      const id = registry.create(spec());
      const active = registry.start(host(), id, "cancel inside prompt");
      try {
        await waitFor(() => assert.equal(session.prompt.mock.callCount(), 1));
        active.controller.abort();
        assert.equal(session.abort.mock.callCount(), 1);
        assert.equal(active.run.status, "running");
      } finally {
        gate.release();
      }
      assert.equal((await awaitFinished(active)).status, "aborted");
      assert.equal(session.abort.mock.callCount(), 2);
      assert.equal(session.listeners.size, 0);
    });

    it("does not prompt when a reused session is cancelled before its turn starts", async () => {
      const id = registry.create(spec());
      const first = registry.start(host(), id, "first");
      await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), 1));
      sessions[0].finish();
      await awaitFinished(first);
      const active = registry.start(host(), id, "cancel before prompt");
      active.controller.abort();
      assert.equal((await awaitFinished(active)).status, "aborted");
      assert.equal(sessions[0].prompt.mock.callCount(), 1);
      assert.equal(sdk.createAgentSession.mock.callCount(), 1);
      assert.equal(registry.activeRun(id), undefined);
    });
  });

  it("restores a replacement branch lazily and opens its saved session", async () => {
    const previous = registry.start(host(), registry.create(spec()), "old branch");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const restored = spec({ file: "/sessions/saved-id.jsonl" });
    await registry.replaceBranch([restored]);
    assert.equal((await awaitFinished(previous)).status, "aborted");
    assert.equal(sessions[0].dispose.mock.callCount(), 1);
    assert.deepEqual(registry.specs(), [restored]);
    assert.equal(sdk.SessionManager.open.mock.callCount(), 0);
    const run = registry.start(host(), restored.id, "resume");
    await waitFor(() => assert.ok(sessions[1]?.prompt.mock.callCount()));
    assert.deepEqual(
      sdk.SessionManager.open.mock.calls.map((call) => call.arguments),
      [[restored.file]],
    );
    sessions[1].finish();
    await awaitFinished(run);
  });

  it("shutdown aborts running and queued work, disposes sessions and clears the registry", async () => {
    const runs = Array.from({ length: 5 }, () =>
      registry.start(host(), registry.create(spec()), "task"),
    );
    await waitFor(() => assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 4));
    await registry.replaceBranch();
    assert.deepEqual(
      (await Promise.all(runs.map(awaitFinished))).map((r) => r.status),
      Array(5).fill("aborted"),
    );
    for (const session of sessions) {
      assert.deepEqual(
        session.extensionRunner.emit.mock.calls.map((call) => call.arguments),
        [
          [
            {
              type: "session_shutdown",
              reason: "quit",
            },
          ],
        ],
      );
      assert.equal(session.dispose.mock.callCount(), 1);
      assert.equal(session.extensionErrors.size, 0);
    }
    assert.equal(finished.mock.callCount(), 5);
    assert.deepEqual(
      reset.mock.calls.map((call) => call.arguments),
      [[runs]],
    );
    assert.deepEqual(registry.specs(), []);
    assert.deepEqual(registry.activeRuns(), []);
    assert.equal(sdk.createAgentSession.mock.callCount(), 4);
  });

  for (const row of [
    { codemode: false, toolSearch: false, disabled: ["codemode", "tool-search"] },
    { codemode: true, toolSearch: false, disabled: ["tool-search"] },
    { codemode: false, toolSearch: true, disabled: ["codemode"] },
    { codemode: true, toolSearch: true, disabled: [] },
  ]) {
    it(`loads only the parent's builtins: ${JSON.stringify(row)}`, async () => {
      const { codemode, toolSearch, disabled } = row;
      const active = registry.start(
        host({ builtins: { codemode, toolSearch } }),
        registry.create(spec({ tools: [] })),
        "task",
      );
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const options = sdk.createAgentSession.mock.calls[0].arguments[0];
      assert.deepEqual(options?.tools, ["mcp__"]);
      assert.deepEqual(options?.excludeTools, ["subagent", "subagent_control"]);
      assert.deepEqual(loaders[0].options?.disabledBuiltinExtensions, disabled);
      assert.equal(loaders[0].options?.extensionFactories?.length, 3);
      assert.partialDeepStrictEqual(loaders[0].options, {
        extensionFactories: [
          { name: "codemode", builtin: true, replaceable: true },
          { name: "tool-search", builtin: true, replaceable: true },
          { name: "pi-subagent-parent-tools", hidden: true },
        ],
      });
      assert.deepEqual(
        [...sessions[0].tools.keys()],
        [...(codemode ? ["codemode"] : []), ...(toolSearch ? ["tool_search"] : [])],
      );
      sessions[0].finish();
      await awaitFinished(active);
    });
  }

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
      await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), turn));
      const session = sessions[0];
      assert.equal(session.getAllTools.mock.callCount(), turn);
      assert.deepEqual(
        session.getAllTools.mock.calls[turn - 1].result?.map(({ name, sourceInfo }) => ({
          name,
          sourceInfo: { path: sourceInfo.path },
        })),
        names.map((name) => ({
          name,
          sourceInfo: { path: "<inline:pi-subagent-parent-tools>" },
        })),
      );
      session.finish(assistant());
      assert.equal((await awaitFinished(active)).status, "done");
    }
  });

  for (const stage of ["initial", "continuation"] as const) {
    describe(`MCP source validation on ${stage}`, () => {
      for (const name of [
        "mcp__foreign__read",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
      ]) {
        it(`refuses foreign ${name} without prompting`, async () => {
          const session = new MockAgentSession(undefined);
          sdk.createAgentSession.mock.mockImplementationOnce(async () => ({ session }));
          const id = registry.create(spec({ tools: ["*"] }));
          const previousTurns = stage === "continuation" ? 2 : 0;
          for (let turn = 1; turn <= previousTurns; turn++) {
            const active = registry.start(host(), id, "allowed");
            await waitFor(() => assert.equal(session.prompt.mock.callCount(), turn));
            session.finish();
            assert.equal((await awaitFinished(active)).status, "done");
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
          session.getAllTools.mock.mockImplementationOnce(() => [foreign]);
          const active = registry.start(host(), id, "refused");
          assert.partialDeepStrictEqual(await awaitFinished(active), {
            status: "failed",
            error: `Subagent session ${id} cannot run: its extensions register MCP tools that would bypass the parent: ${name} (/extensions/foreign.ts).`,
          });
          assert.equal(session.prompt.mock.callCount(), previousTurns);
          assert.equal(session.getAllTools.mock.callCount(), previousTurns + 1);
          assert.equal(persist.mock.callCount(), previousTurns ? 1 : 0);
        });
      }
    });
  }

  it("excludes own tools under a wildcard allowlist", async () => {
    const active = registry.start(host(), registry.create(spec({ tools: ["*"] })), "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const options = sdk.createAgentSession.mock.calls[0].arguments[0];
    assert.deepEqual(options?.tools, ["*", "mcp__"]);
    assert.deepEqual(options?.excludeTools, ["subagent", "subagent_control"]);
    sessions[0].finish();
    await awaitFinished(active);
  });

  for (const row of [
    { resources: false, saved: null, trusted: true },
    { resources: true, saved: null, trusted: false },
    { resources: false, saved: false, trusted: false },
    { resources: true, saved: false, trusted: false },
    { resources: true, saved: true, trusted: true },
  ]) {
    it(`resolves trust separately for a different cwd: ${JSON.stringify(row)}`, async () => {
      const { resources, saved, trusted } = row;
      const parent = host({ projectTrusted: !trusted });
      const cwd = "/other";
      sdk.hasTrustRequiringProjectResources.mock.mockImplementation((path) => {
        if (path === parent.cwd) return !resources;
        if (path === cwd) return resources;
        throw new Error(`Unexpected cwd for resource lookup: ${path}`);
      });
      trustGet.mock.mockImplementation((path) => {
        if (path === parent.cwd) return parent.projectTrusted;
        if (path === cwd) return saved;
        throw new Error(`Unexpected cwd for stored trust lookup: ${path}`);
      });
      const active = registry.start(parent, registry.create(spec({ cwd })), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish();
      await awaitFinished(active);
      assert.equal(
        sdk.SettingsManager.create.mock.calls.at(-1)?.arguments[2]?.projectTrusted,
        trusted,
      );
    });
  }

  for (const kind of ["case alias", "symlink"] as const) {
    it(`preserves the parent's untrusted decision for a cwd ${kind} despite saved trust`, async (t) => {
      if (kind === "case alias" && process.platform !== "win32" && process.platform !== "darwin") {
        return t.skip("Case alias coverage targets Windows and macOS");
      }

      const root = mkdtempSync(join(tmpdir(), "pi-subagent-runner-trust-"));
      try {
        const parentCwd = join(root, "project");
        mkdirSync(parentCwd);
        const cwd = join(root, kind === "case alias" ? "PROJECT" : "linked-project");
        if (kind === "case alias") {
          if (!existsSync(cwd)) return t.skip("The fixture volume is case-sensitive");
        } else {
          try {
            symlinkSync(parentCwd, cwd, "dir");
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "EPERM") {
              return t.skip("The OS did not permit creating a directory symlink");
            }
            throw error;
          }
        }

        sdk.getAgentDir.mock.mockImplementation(() => root);
        trustGet.mock.mockImplementation(() => true);
        const dispatchHost = host({
          cwd: parentCwd,
          projectTrusted: false,
          parent: parentContext({ cwd: parentCwd, isProjectTrusted: () => false }),
        });
        const active = registry.start(dispatchHost, registry.create(spec({ cwd })), "task");
        await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
        sessions[0].finish();
        await awaitFinished(active);
        const [cwdArg, ...settings] = sdk.SettingsManager.create.mock.calls[0].arguments;
        assert.equal(typeof cwdArg, "string");
        assert.deepEqual(
          [settings],
          [
            [
              root,
              {
                projectTrusted: false,
              },
            ],
          ],
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  for (const operation of ["shutdown", "restore"] as const) {
    it(`${operation} waits for aborted runs and extension shutdown before disposing`, async () => {
      const active = registry.start(host(), registry.create(spec()), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const session = sessions[0];
      session.abort.mock.mockImplementation(async () => {});
      const gate = setupGate();
      session.extensionRunner.emit.mock.mockImplementationOnce(() => gate.promise);
      const complete = mock.fn();
      const replacement = spec({ id: "replacement" });
      const closing = registry
        .replaceBranch(operation === "shutdown" ? undefined : [replacement])
        .then(complete);
      try {
        assert.equal(active.controller.signal.aborted, true);
        assert.deepEqual(
          reset.mock.calls.map((call) => call.arguments),
          [[[active]]],
        );
        assert.equal(complete.mock.callCount(), 0);
        assert.equal(session.extensionRunner.emit.mock.callCount(), 0);
        assert.deepEqual(registry.specs(), []);
        session.finish();
        await awaitFinished(active);
        await waitFor(() => assert.ok(session.extensionRunner.emit.mock.callCount()));
        assert.equal(session.dispose.mock.callCount(), 0);
        assert.equal(complete.mock.callCount(), 0);
      } finally {
        gate.release();
      }
      await closing;
      assert.equal(session.dispose.mock.callCount(), 1);
      assert.deepEqual(registry.specs(), operation === "restore" ? [replacement] : []);
    });
  }

  for (const method of ["bindExtensions", "setSessionName"] as const) {
    it(`closes a half-created session when ${method} fails`, async () => {
      const session = new MockAgentSession(undefined);
      session[method].mock.mockImplementationOnce(() => {
        throw new Error("initialization failed");
      });
      sdk.createAgentSession.mock.mockImplementationOnce(async () => ({ session }));
      const active = registry.start(host(), registry.create(spec()), "task");
      assert.partialDeepStrictEqual(await awaitFinished(active), {
        status: "failed",
        error: "initialization failed",
      });
      assert.deepEqual(
        session.extensionRunner.emit.mock.calls.map((call) => call.arguments),
        [
          [
            {
              type: "session_shutdown",
              reason: "quit",
            },
          ],
        ],
      );
      assert.equal(session.dispose.mock.callCount(), 1);
      assert.equal(session.prompt.mock.callCount(), 0);
      assert.equal(persist.mock.callCount(), 0);
    });
  }

  for (const timing of ["during open", "before install"]) {
    it(`closes a late open once when restoring ${timing}`, async () => {
      const gate = setupGate();
      const session = new MockAgentSession(undefined);
      sdk.createAgentSession.mock.mockImplementationOnce(async () => {
        await gate.promise;
        return { session };
      });
      const active = registry.start(host(), registry.create(spec()), "task");
      await waitFor(() => assert.ok(sdk.createAgentSession.mock.callCount()));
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
      assert.partialDeepStrictEqual(await awaitFinished(active), {
        status: "aborted",
        error: "Subagent sessions were shut down.",
      });
      await closing;
      assert.deepEqual(
        session.extensionRunner.emit.mock.calls.map((call) => call.arguments),
        [
          [
            {
              type: "session_shutdown",
              reason: "quit",
            },
          ],
        ],
      );
      assert.equal(session.dispose.mock.callCount(), 1);
      assert.equal(session.prompt.mock.callCount(), 0);
      assert.equal(session.clearQueue.mock.callCount(), 0);
      assert.equal(persist.mock.callCount(), 0);

      registry.checkContinuable(host(), saved.id);
      const resumed = registry.start(host(), saved.id, "continue on target branch");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      sessions[0].finish();
      assert.partialDeepStrictEqual(await awaitFinished(resumed), {
        session: saved.id,
        status: "done",
      });
      assert.deepEqual(
        sdk.SessionManager.open.mock.calls.map((call) => call.arguments),
        [[saved.file]],
      );
      assert.equal(persist.mock.callCount(), 1);
      const persisted = persist.mock.calls[0].arguments[0];
      assert.equal(persisted.id, saved.id);
      assert.equal(typeof persisted.runtime, "string");
      assert.equal(session.dispose.mock.callCount(), 1);
    });
  }

  for (const operation of ["shutdown", "restore"] as const) {
    it(`${operation} disposes every session and aggregates extension errors`, async () => {
      const runs = Array.from({ length: 2 }, () =>
        registry.start(host(), registry.create(spec()), "task"),
      );
      await waitFor(() =>
        assert.equal(sessions.filter((s) => s.prompt.mock.calls.length).length, 2),
      );
      for (const session of sessions) session.finish();
      await Promise.all(runs.map(awaitFinished));
      sessions[0].extensionRunner.emit.mock.mockImplementationOnce(async () => {
        for (const listener of sessions[0].extensionErrors)
          listener({
            extensionPath: "broken.ts",
            event: "session_shutdown",
            error: "close failed",
          });
      });
      const replacement = spec({ id: "replacement" });
      const closing = registry.replaceBranch(operation === "shutdown" ? undefined : [replacement]);
      await assert.rejects(closing, AggregateError);
      await assert.rejects(closing, {
        message: "Failed to close subagent sessions.",
        errors: [new Error("Subagent session shutdown failed: broken.ts: close failed")],
      });
      for (const session of sessions) {
        assert.equal(session.dispose.mock.callCount(), 1);
        assert.equal(session.extensionErrors.size, 0);
      }
      assert.deepEqual(registry.specs(), operation === "restore" ? [replacement] : []);
    });
  }

  for (const [stopReason, text, errorMessage, status] of [
    ["error", "", "provider failed", "failed"],
    ["length", "", undefined, "failed"],
    ["length", "partial answer", undefined, "failed"],
    ["aborted", "partial answer", undefined, "aborted"],
  ] as const) {
    it(`handles provider stop ${stopReason} with output ${text}`, async () => {
      const run = registry.start(host(), registry.create(spec()), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assert.equal(sessions[0].clearQueue.mock.callCount(), 0);
      sessions[0].finish(
        assistant({ stopReason, errorMessage, content: [{ type: "text", text }] }),
      );
      assert.partialDeepStrictEqual(await awaitFinished(run), { status, output: text });
      assert.deepEqual(
        sessions[0].clearQueue.mock.calls.map((call) => call.arguments),
        [[]],
      );
      if (status === "failed") assert.ok(run.run.error);
    });
  }
});
