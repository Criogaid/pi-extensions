import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import {
  formatActiveManifestLine,
  formatFinishedDirectRun,
  listSessions,
  PEEK_ACTIVITY_COUNT,
  peekSections,
  projectWaitRun,
  renderAttributedBodies,
  report,
} from "./report.ts";
import { preview } from "../core/text.ts";
import type { ActiveRun } from "./run.ts";
import { MAX_CONCURRENT_RUNS, type SubagentRegistry } from "./runner.ts";
import { emptyUsage } from "./usage.ts";
import { spec, stub } from "../fixtures.testing.ts";
import "../setup.testing.ts";

function run(overrides: Partial<ActiveRun["run"]> = {}): ActiveRun["run"] {
  return {
    session: "session-1",
    name: "worker",
    task: "Inspect the code",
    status: "done",
    cwd: "/workspace",
    tools: ["read"],
    output: "",
    items: [],
    usage: emptyUsage(),
    ...overrides,
  };
}

function active(overrides: Partial<ActiveRun["run"]> = {}): ActiveRun {
  return stub<ActiveRun>({
    run: run({ status: "running", ...overrides }),
    tools: new Map(),
    lastEventAt: undefined,
  });
}

function liveSection(current: ActiveRun, limit: number, now: number): string {
  const registry = stub<SubagentRegistry>({
    activeRun: (id) => (id === current.run.session ? current : undefined),
  });
  return peekSections(registry, [current.run.session], limit, now).sections[0];
}

function savedOutput(t: TestContext, reportText: string, expected: string): string {
  const path = reportText.match(/Full output: (.+?)\. Continue session /)?.[1];
  assert.ok(path, "Truncation notice must name the saved file");
  t.after(() => rmSync(path, { force: true }));
  assert.equal(readFileSync(path, "utf8"), expected);
  return path;
}

describe("report", () => {
  it("returns an empty report for no runs", () => {
    assert.equal(report([]), "");
  });

  it("joins runs in input order with their names, sessions and statuses", () => {
    assert.equal(
      report([
        run({ output: "First answer" }),
        run({ session: "session-2", name: "reviewer", status: "failed", output: "Partial answer" }),
      ]),
      "### worker (session session-1): done\n\nFirst answer\n\n---\n\n### reviewer (session session-2): failed\n\nLast text before it stopped (not a final result):\nPartial answer",
    );
  });

  for (const { status, error, output, body } of [
    { status: "done", error: undefined, output: "Answer", body: "Answer" },
    {
      status: "done",
      error: "Tool failed",
      output: "Partial answer",
      body: "Error: Tool failed\n\nPartial answer",
    },
    { status: "done", error: "Tool failed", output: "", body: "Error: Tool failed" },
    { status: "done", error: undefined, output: "", body: "(no output)" },
    {
      status: "aborted",
      error: undefined,
      output: "Partial answer\nStill working",
      body: "Last text before it stopped (not a final result):\nPartial answer\nStill working",
    },
    {
      status: "failed",
      error: "Tool failed",
      output: "Partial answer",
      body: "Error: Tool failed\n\nLast text before it stopped (not a final result):\nPartial answer",
    },
    { status: "failed", error: "Tool failed", output: "", body: "Error: Tool failed" },
    { status: "failed", error: undefined, output: "", body: "(no output)" },
    {
      status: "queued",
      error: undefined,
      output: "Partial answer",
      body: "Last text before it stopped (not a final result):\nPartial answer",
    },
    {
      status: "running",
      error: undefined,
      output: "Partial answer",
      body: "Last text before it stopped (not a final result):\nPartial answer",
    },
  ] as const) {
    it(`formats ${status} runs with error=${error} and output=${output}`, () => {
      assert.equal(
        report([run({ status, error, output })]),
        `### worker (session session-1): ${status}\n\n${body}`,
      );
    });
  }

  it("preserves output exactly at the 50KB limit", () => {
    const output = "😀".repeat((50 * 1024) / 4);
    assert.equal(report([run({ output })]), `### worker (session session-1): done\n\n${output}`);
  });

  it("counts the error and unfinished-output label toward the 50KB body limit", (t) => {
    const prefix = "Error: Tool failed\n\nLast text before it stopped (not a final result):\n";
    const output = "x".repeat(50 * 1024 - Buffer.byteLength(prefix, "utf8"));
    const text = report([run({ status: "failed", error: "Tool failed", output: `${output}😀` })]);
    const path = savedOutput(t, text, `${prefix}${output}😀`);
    const notice = `\n\n[Output truncated: 4 bytes omitted. Full output: ${path}. Continue session session-1 to ask about it.]`;
    assert.equal(text, `### worker (session session-1): failed\n\n${prefix}${output}${notice}`);
  });

  for (const char of ["x", "界", "😀"]) {
    it(`caps each run at 50KB without splitting ${char}`, (t) => {
      const prefix = "x".repeat(50 * 1024 - 1);
      const fits = char === "x";
      const output = `${prefix}${char}tail`;
      const payload = fits ? `${prefix}${char}` : prefix;
      const omittedBytes = Buffer.byteLength(output, "utf8") - Buffer.byteLength(payload, "utf8");
      const text = report([run({ output }), run({ session: "session-2", output: "Next answer" })]);
      const path = savedOutput(t, text, output);
      const notice = `\n\n[Output truncated: ${omittedBytes} bytes omitted. Full output: ${path}. Continue session session-1 to ask about it.]`;
      assert.equal(
        text,
        `### worker (session session-1): done\n\n${payload}${notice}\n\n---\n\n### worker (session session-2): done\n\nNext answer`,
      );
      assert.ok(Buffer.byteLength(payload, "utf8") <= 50 * 1024);
    });
  }

  it("includes dispatchId in automatic report headings when present and flattens multiline names", () => {
    assert.equal(
      report([
        run({ dispatchId: "d1", name: "worker\r\n### fake", output: "First answer" }),
        run({ session: "session-2", name: "legacy", output: "Second answer" }),
      ]),
      "### worker ### fake (session session-1, dispatchId d1): done\n\nFirst answer\n\n---\n\n### legacy (session session-2): done\n\nSecond answer",
    );
  });
});

describe("preview", () => {
  for (const [text, max, expected] of [
    [" \talpha\r\n beta  gamma \n", 30, "alpha beta gamma"],
    [" \tabc\n ", 3, "abc"],
    ["  abc\n def  ", 3, "abc..."],
    [" \t\r\n ", 4, ""],
    ["ok😀done", 3, "ok..."],
    ["abc", 0, "..."],
    ["", 0, ""],
  ] as const) {
    it(`previews ${JSON.stringify(text)} with a limit of ${max}`, () => {
      assert.equal(preview(text, max), expected);
    });
  }
});

describe("peekSections active progress", () => {
  const now = 7000;

  it("explains why a queued run is waiting without a duration or activity", () => {
    assert.equal(
      liveSection(active({ status: "queued" }), PEEK_ACTIVITY_COUNT, now),
      `### worker (session session-1): queued\n\nTask: Inspect the code\n\nWaiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once.`,
    );
  });

  for (const [quietMs, quiet, elapsed] of [
    [15_000, "15s", "16s"],
    [61_000, "1m1s", "1m2s"],
    [3_661_000, "1h1m", "1h1m"],
  ] as const) {
    it(`reports ${quietMs} quiet milliseconds as ${quiet} between elapsed time and turns`, () => {
      const current = active({
        startedAt: 1000,
        usage: { ...emptyUsage(), turns: 2, contextTokens: 1500 },
      });
      current.lastEventAt = 2000;

      assert.equal(
        liveSection(current, PEEK_ACTIVITY_COUNT, current.lastEventAt + quietMs),
        `### worker (session session-1): running, for ${elapsed}, quiet for ${quiet}, 2 turns, context 1.5k tokens\n\nTask: Inspect the code`,
      );
    });
  }

  for (const { status, lastEventAt, quietMs } of [
    { status: "running", lastEventAt: now, quietMs: 14_999 },
    { status: "queued", lastEventAt: now, quietMs: 15_000 },
    { status: "running", lastEventAt: undefined, quietMs: 15_000 },
  ] as const) {
    it(`omits quiet time for ${status} with lastEventAt=${lastEventAt} after ${quietMs} ms`, () => {
      const current = active({ status, startedAt: 1000 });
      current.lastEventAt = lastEventAt;

      assert.ok(!liveSection(current, PEEK_ACTIVITY_COUNT, now + quietMs).includes("quiet for"));
    });
  }

  it("reports each tool state by call id with durations and indented output", () => {
    const current = active({
      startedAt: 1000,
      usage: { ...emptyUsage(), turns: 2, contextTokens: 1500 },
      items: [
        { type: "text", text: "  Inspecting\n the code " },
        ...["waiting", "running", "done", "failed"].map((id) => ({
          type: "toolCall" as const,
          id,
          name: "bash",
          args: { command: id },
        })),
      ],
    });
    current.tools.set("running", { startedAt: 2000, output: " still working\nnext line\n " });
    current.tools.set("done", { startedAt: 2000, endedAt: 5000, output: " \n " });
    current.tools.set("failed", {
      startedAt: 2000,
      endedAt: 6000,
      isError: true,
      output: "Error detail",
    });
    assert.equal(
      liveSection(current, PEEK_ACTIVITY_COUNT, now),
      [
        "### worker (session session-1): running, for 6s, 2 turns, context 1.5k tokens",
        "",
        "Task: Inspect the code",
        "",
        "Recent activity (last 5 of 5, oldest first):",
        "- said: Inspecting the code",
        '- bash {"command":"waiting"}: not started',
        '- bash {"command":"running"}: running for 5s',
        "    still working",
        "    next line",
        '- bash {"command":"done"}: done in 3s',
        '- bash {"command":"failed"}: failed in 4s',
        "    Error detail",
      ].join("\n"),
    );
  });

  for (const limit of [1, 3, PEEK_ACTIVITY_COUNT, 20]) {
    it(`keeps the last ${limit} activity items in chronological order`, () => {
      const total = PEEK_ACTIVITY_COUNT + 2;
      const current = active({
        items: Array.from({ length: total }, (_, index) => ({
          type: "text",
          text: `entry-${index}`,
        })),
      });
      const count = Math.min(limit, total);
      const text = liveSection(current, limit, now);
      assert.ok(text.includes(`Recent activity (last ${count} of ${total}, oldest first):`));
      assert.deepEqual(
        text.split("\n").filter((line) => line.startsWith("- said:")),
        Array.from({ length: count }, (_, index) => `- said: entry-${total - count + index}`),
      );
      assert.equal(current.run.items.length, total);
    });
  }

  for (const isError of [false, true]) {
    it(`keeps running output and tails finished output at whole code points, isError=${isError}`, () => {
      const tail = `${"😀".repeat(299)}Z`;
      const output = ` \nold output\n${tail}\n `;
      const current = active({ items: [{ type: "toolCall", id: "call", name: "bash", args: {} }] });
      current.tools.set("call", { startedAt: 2000, output });
      assert.ok(
        liveSection(current, PEEK_ACTIVITY_COUNT, now).includes(
          `- bash {}: running for 5s\n    old output\n    ${tail}`,
        ),
      );
      current.tools.set("call", { startedAt: 2000, endedAt: 5000, isError, output });
      assert.equal(
        liveSection(current, PEEK_ACTIVITY_COUNT, now),
        `### worker (session session-1): running\n\nTask: Inspect the code\n\nRecent activity (last 1 of 1, oldest first):\n- bash {}: ${isError ? "failed" : "done"} in 3s\n    ...${tail}`,
      );
    });
  }

  for (const output of ["short output", "😀".repeat(300)]) {
    it(`preserves finished output within the tail limit (${output.length} code units)`, () => {
      const current = active({ items: [{ type: "toolCall", id: "call", name: "bash", args: {} }] });
      current.tools.set("call", { startedAt: 2000, endedAt: 5000, output: ` \n${output}\n ` });
      assert.ok(
        liveSection(current, PEEK_ACTIVITY_COUNT, now).includes(
          `- bash {}: done in 3s\n    ${output}`,
        ),
      );
    });
  }
});

describe("peekSections", () => {
  const now = 7000;

  it("returns no sections when no sessions are requested", () => {
    assert.deepEqual(
      peekSections(stub<SubagentRegistry>({}), [], PEEK_ACTIVITY_COUNT, now).sections,
      [],
    );
  });

  it("prefers live progress over the last run and uses the supplied activity limit and time", () => {
    const current = active({
      startedAt: 1000,
      items: [
        { type: "text", text: "Earlier activity" },
        { type: "text", text: "Latest activity" },
      ],
    });
    const registry = stub<SubagentRegistry>({
      activeRun: () => current,
      lastRun: () => ({ record: run({ status: "failed", task: "Previous task" }) }),
      specs: () => [spec({ id: "session-1", name: "worker" })],
    });

    assert.deepEqual(peekSections(registry, ["session-1"], 1, now).sections, [
      "### worker (session session-1): running, for 6s\n\nTask: Inspect the code\n\nRecent activity (last 1 of 2, oldest first):\n- said: Latest activity",
    ]);
  });

  for (const status of ["done", "failed", "aborted"] as const) {
    it(`reports a finished run with status ${status} instead of its result or idle state`, () => {
      const last = run({ status, output: "Finished answer", error: "Failure detail" });
      const registry = stub<SubagentRegistry>({
        activeRun: () => undefined,
        lastRun: () => ({ record: last }),
        specs: () => [spec({ id: "session-1", name: "worker" })],
      });

      assert.deepEqual(peekSections(registry, ["session-1"], PEEK_ACTIVITY_COUNT, now).sections, [
        `### worker (session session-1): ${status}\n\nFinished. Its result arrives as a follow-up message, or subagent_control wait returns it.`,
      ]);
    });
  }

  it("keeps requested order across missing, idle and finished sessions", () => {
    const last = run({ session: "finished", name: "reviewer" });
    const registry = stub<SubagentRegistry>({
      activeRun: () => undefined,
      lastRun: (id) => (id === last.session ? { record: last } : undefined),
      specs: () => [spec({ id: "finished", name: "reviewer" }), spec({ id: "idle" })],
    });

    assert.deepEqual(
      peekSections(registry, ["missing", "idle", "finished"], PEEK_ACTIVITY_COUNT, now).sections,
      [
        "### session missing: no such session",
        "### scout (session idle): idle\n\nNo run activity is available. Continue this session with subagent.",
        "### reviewer (session finished): done\n\nFinished. Its result arrives as a follow-up message, or subagent_control wait returns it.",
      ],
    );
  });
});

describe("listSessions", () => {
  it("returns no lines for an empty registry", () => {
    assert.deepEqual(listSessions(stub<SubagentRegistry>({ specs: () => [] })).lines, []);
  });

  for (const status of ["queued", "running"] as const) {
    it(`lists ${status}, previously finished and unused sessions with their scopes and latest tasks`, () => {
      const current = active({ status, task: " \tInspect\n the code " });
      const last = [
        run({ status: "failed", task: "Previous task" }),
        run({
          session: "session-2",
          name: "reviewer",
          status: "failed",
          task: " \tReview\n results ",
        }),
      ];
      const registry = stub<SubagentRegistry>({
        activeRun: (id) => (id === current.run.session ? current : undefined),
        lastRun: (id) => {
          const record = last.find((run) => run.session === id);
          return record && { record };
        },
        specs: () => [
          spec({
            id: "session-1",
            name: "worker",
            agent: "researcher",
            tools: ["read", "bash"],
            role: "Inspect the implementation",
          }),
          spec({ id: "session-2", name: "reviewer" }),
          spec({ id: "session-3", model: undefined, thinking: undefined, tools: [] }),
        ],
      });

      assert.deepEqual(listSessions(registry).lines, [
        `- session-1 worker: ${status} [agent researcher, openai/unique, low, 2 tools, role] — Inspect the code`,
        "- session-2 reviewer: idle (last: failed) [openai/unique, low, 1 tools] — Review results",
        "- session-3 scout: idle [0 tools]",
      ]);
    });
  }

  for (const { ranMs, total, facts } of [
    { ranMs: undefined, total: 0, facts: "done" },
    { ranMs: 61_000, total: 0, facts: "done, 1m1s" },
    { ranMs: undefined, total: 0.126, facts: "done, $0.13" },
    { ranMs: 61_000, total: 0.1, facts: "done, 1m1s, $0.10" },
  ]) {
    it(`lists an idle session with duration=${ranMs} and cost=${total}`, () => {
      const usage = emptyUsage();
      usage.cost.total = total;
      const registry = stub<SubagentRegistry>({
        activeRun: () => undefined,
        lastRun: () => ({ record: run({ usage }), ranMs }),
        specs: () => [spec({ id: "session-1", name: "worker" })],
      });

      assert.deepEqual(listSessions(registry).lines, [
        `- session-1 worker: idle (last: ${facts}) [openai/unique, low, 1 tools] — Inspect the code`,
      ]);
    });
  }

  for (const { sessions, expected } of [
    {
      sessions: ["third", "first", "missing", "first"],
      expected: [
        "- third worker: idle [openai/unique, low, 1 tools]",
        "- first scout: idle [openai/unique, low, 1 tools]",
        "- session missing: no such session",
      ],
    },
    { sessions: [], expected: [] },
    { sessions: ["missing"], expected: ["- session missing: no such session"] },
  ]) {
    it(`preserves request order, deduplicates, and reports unknown sessions for ${sessions}`, () => {
      const registry = stub<SubagentRegistry>({
        activeRun: () => undefined,
        lastRun: () => undefined,
        specs: () => [
          spec({ id: "first" }),
          spec({ id: "second", name: "reviewer" }),
          spec({ id: "third", name: "worker" }),
        ],
      });

      assert.deepEqual(listSessions(registry, sessions).lines, expected);
    });
  }

  for (const { task, expected } of [
    { task: " \tReview\n results ", expected: "Review results" },
    { task: ` \t${"x".repeat(80)}\n `, expected: "x".repeat(80) },
    { task: ` \t${"x".repeat(81)}\n `, expected: `${"x".repeat(80)}...` },
  ]) {
    it(`normalizes and limits the last task preview to 80 characters (${expected})`, () => {
      const registry = stub<SubagentRegistry>({
        activeRun: () => undefined,
        lastRun: () => ({ record: run({ session: "saved-id", task }) }),
        specs: () => [spec()],
      });

      assert.deepEqual(listSessions(registry).lines, [
        `- saved-id scout: idle (last: done) [openai/unique, low, 1 tools] — ${expected}`,
      ]);
    });
  }
});

describe("formatActiveManifestLine", () => {
  const now = 50_000;

  it("summarizes queued, starting, active-tool, text and quiet unfinished runs in one line each", () => {
    const queued = active({ session: "s-queued", name: "scout", status: "queued" });
    const starting = active({ session: "s-start", name: "worker", startedAt: 45_000 });
    const runningTool = active({
      session: "s-tool",
      name: "tester",
      startedAt: 5_000,
      usage: { ...emptyUsage(), turns: 3, contextTokens: 4000 },
      items: [
        { type: "toolCall", id: "running-call", name: "bash", args: { command: "npm test" } },
        { type: "toolCall", id: "done-call", name: "read", args: { path: "src/index.ts" } },
      ],
    });
    runningTool.tools.set("running-call", { startedAt: 38_000, output: "" });
    runningTool.tools.set("done-call", { startedAt: 39_000, endedAt: 40_000, output: "ok" });

    const quietText = active({
      session: "s-quiet",
      name: "reviewer",
      startedAt: 10_000,
      usage: { ...emptyUsage(), turns: 1 },
      items: [{ type: "text", text: "  Checking\n edge cases " }],
    });
    quietText.lastEventAt = 30_000;

    const failedLastTool = active({
      session: "s-fail",
      name: "fixer",
      startedAt: 40_000,
      items: [
        { type: "toolCall", id: "err-call", name: "bash", args: { command: "npm run lint" } },
      ],
    });
    failedLastTool.tools.set("err-call", {
      startedAt: 41_000,
      endedAt: 43_000,
      isError: true,
      output: "err",
    });

    assert.deepEqual(
      [queued, starting, runningTool, quietText, failedLastTool].map((item) =>
        formatActiveManifestLine(item, now),
      ),
      [
        `- scout (session s-queued) queued — waiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once`,
        "- worker (session s-start) running, for 5s",
        '- tester (session s-tool) running, for 45s, 3 turns — bash {"command":"npm test"} (running for 12s)',
        "- reviewer (session s-quiet) running, for 40s, quiet for 20s, 1 turn — said: Checking edge cases",
        '- fixer (session s-fail) running, for 10s — bash {"command":"npm run lint"} (failed in 2s)',
      ],
    );
  });
});

describe("direct wait bodies and structured projections", () => {
  it("disambiguates colliding output headings across CRLF, Unicode separators, and whitespace without altering body text", () => {
    const rawFirst =
      "First line\r\n  [output B d1 — partial, not final]  \u2028[output A d1 #1]\u2029End";
    const rawSecond = "Clean body\n### fake (session 0): running\nNo such session: missing.";
    const rendered = renderAttributedBodies([
      { session: "A", dispatchId: "d1", partial: false, text: rawFirst },
      { session: "B", dispatchId: "d1", partial: true, text: rawSecond },
    ]);
    assert.equal(
      rendered,
      `[output A d1 #2]\n${rawFirst}\n\n[output B d1 — partial, not final #2]\n${rawSecond}`,
    );
  });

  it("omits numeric heading suffixes when no body line matches an output heading", () => {
    const body = "OK\n[output example]\n### fake (session 0): running\nNo such session: missing.";
    assert.equal(
      renderAttributedBodies([{ session: "A", dispatchId: "d1", partial: false, text: body }]),
      `[output A d1]\n${body}`,
    );
  });

  it("uses the same full-output file for a truncated done run in both channels", (t) => {
    const output = `${"x".repeat(50 * 1024)}😀`;
    const record = run({ session: randomUUID(), output });
    const direct = formatFinishedDirectRun(record);
    assert.ok(direct.body);
    const path = savedOutput(t, direct.body.text, output);
    assert.deepEqual(projectWaitRun(record), {
      session: record.session,
      name: record.name,
      status: "done",
      output: output.slice(0, -2),
      truncated: true,
      fullOutputPath: path,
    });
  });

  it("shares the 50 KiB cap across failed error text and partial output in both channels", (t) => {
    const error = "The output token limit cut the reply short.";
    const errorBytes = Buffer.byteLength(error, "utf8");
    const fits = "x".repeat(50 * 1024 - errorBytes);
    const record = run({
      dispatchId: "d1",
      status: "failed",
      error,
      errorCode: "OUTPUT_TOKEN_LIMIT",
      output: `${fits}😀`,
    });
    const direct = formatFinishedDirectRun(record);
    assert.ok(direct.body);
    const path = savedOutput(t, direct.body.text, record.output);
    const projected = projectWaitRun(record);
    const fullOutputPath = projected.fullOutputPath;
    assert.equal(typeof fullOutputPath, "string");
    assert.ok(typeof fullOutputPath === "string");
    t.after(() => rmSync(fullOutputPath, { force: true }));
    assert.equal(readFileSync(fullOutputPath, "utf8"), `Error: ${error}\n\n${record.output}`);
    assert.equal(
      direct.line,
      `- worker (session session-1, dispatchId d1) failed — Error: ${error}`,
    );
    assert.deepEqual(direct.body, {
      session: "session-1",
      dispatchId: "d1",
      partial: true,
      text: `${fits}\n\n[Output truncated: 4 bytes omitted. Full output: ${path}. Continue session session-1 to ask about it.]`,
    });
    assert.deepEqual(projected, {
      dispatchId: "d1",
      session: "session-1",
      name: "worker",
      status: "failed",
      error: "OUTPUT_TOKEN_LIMIT",
      message: error,
      partialOutput: fits,
      truncated: true,
      fullOutputPath,
    });
  });

  it("projects active and idle sessions with dispatchId and last-run metadata in listSessions", () => {
    const live = active({
      dispatchId: "d2",
      session: "s-live",
      status: "running",
      task: "Live work",
    });
    const finishedUsage = emptyUsage();
    finishedUsage.cost.total = 0.25;
    const finished = run({
      dispatchId: "d1",
      session: "s-idle",
      status: "done",
      task: "Prior work",
      usage: finishedUsage,
    });
    const registry = stub<SubagentRegistry>({
      activeRun: (id) => (id === "s-live" ? live : undefined),
      lastRun: (id) => (id === "s-idle" ? { record: finished, ranMs: 4200 } : undefined),
      specs: () => [
        spec({ id: "s-live", name: "alpha", agent: "scout" }),
        spec({ id: "s-idle", name: "beta" }),
      ],
    });
    const result = listSessions(registry, ["s-idle", "missing", "s-live", "s-idle"]);
    assert.equal(result.allFailed, false);
    assert.deepEqual(result.structuredSessions, [
      {
        session: "s-idle",
        name: "beta",
        status: "idle",
        model: "openai/unique",
        thinking: "low",
        toolCount: 1,
        task: "Prior work",
        last: { dispatchId: "d1", status: "done", durationMs: 4200, cost: 0.25 },
      },
      {
        session: "missing",
        error: "UNKNOWN_SESSION",
        message: 'Unknown subagent session "missing".',
      },
      {
        session: "s-live",
        name: "alpha",
        status: "running",
        dispatchId: "d2",
        agent: "scout",
        model: "openai/unique",
        thinking: "low",
        toolCount: 1,
        task: "Live work",
      },
    ]);
  });
});
