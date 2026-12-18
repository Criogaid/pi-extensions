import { describe, expect, it } from "vitest";
import {
  formatActiveManifestLine,
  formatFinishedDirectRun,
  listSessions,
  PEEK_ACTIVITY_COUNT,
  peekSections,
  preview,
  projectWaitRun,
  renderAttributedBodies,
  report,
} from "../src/report.js";
import { type ActiveRun, MAX_CONCURRENT_RUNS, type SubagentRegistry } from "../src/runner.js";
import { emptyUsage } from "../src/usage.js";
import { spec, stub } from "./fixtures.js";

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

describe("report", () => {
  it("returns an empty report for no runs", () => {
    expect(report([])).toBe("");
  });

  it("joins runs in input order with their names, sessions and statuses", () => {
    expect(
      report([
        run({ output: "First answer" }),
        run({ session: "session-2", name: "reviewer", status: "failed", output: "Partial answer" }),
      ]),
    ).toBe(
      "### worker (session session-1): done\n\nFirst answer\n\n---\n\n### reviewer (session session-2): failed\n\nLast text before it stopped (not a final result):\nPartial answer",
    );
  });

  it.each([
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
  ] as const)(
    "formats $status runs with error=$error and output=$output",
    ({ status, error, output, body }) => {
      expect(report([run({ status, error, output })])).toBe(
        `### worker (session session-1): ${status}\n\n${body}`,
      );
    },
  );

  it("preserves output exactly at the 50KB limit", () => {
    const output = "😀".repeat((50 * 1024) / 4);
    expect(report([run({ output })])).toBe(`### worker (session session-1): done\n\n${output}`);
  });

  it("counts the error and unfinished-output label toward the 50KB body limit", () => {
    const prefix = "Error: Tool failed\n\nLast text before it stopped (not a final result):\n";
    const output = "x".repeat(50 * 1024 - Buffer.byteLength(prefix, "utf8"));
    const notice =
      "\n\n[Output truncated: 4 bytes omitted. Continue session session-1 to ask for the rest.]";
    expect(report([run({ status: "failed", error: "Tool failed", output: `${output}😀` })])).toBe(
      `### worker (session session-1): failed\n\n${prefix}${output}${notice}`,
    );
  });

  it.each(["x", "界", "😀"])("caps each run at 50KB without splitting %s", (char) => {
    const prefix = "x".repeat(50 * 1024 - 1);
    const fits = char === "x";
    const output = `${prefix}${char}tail`;
    const payload = fits ? `${prefix}${char}` : prefix;
    const omittedBytes = Buffer.byteLength(output, "utf8") - Buffer.byteLength(payload, "utf8");
    const notice = `\n\n[Output truncated: ${omittedBytes} bytes omitted. Continue session session-1 to ask for the rest.]`;
    expect(report([run({ output }), run({ session: "session-2", output: "Next answer" })])).toBe(
      `### worker (session session-1): done\n\n${payload}${notice}\n\n---\n\n### worker (session session-2): done\n\nNext answer`,
    );
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(50 * 1024);
  });

  it("includes dispatchId in automatic report headings when present and flattens multiline names", () => {
    expect(
      report([
        run({ dispatchId: "d1", name: "worker\r\n### fake", output: "First answer" }),
        run({ session: "session-2", name: "legacy", output: "Second answer" }),
      ]),
    ).toBe(
      "### worker ### fake (session session-1, dispatchId d1): done\n\nFirst answer\n\n---\n\n### legacy (session session-2): done\n\nSecond answer",
    );
  });
});

describe("preview", () => {
  it.each([
    [" \talpha\r\n beta  gamma \n", 30, "alpha beta gamma"],
    [" \tabc\n ", 3, "abc"],
    ["  abc\n def  ", 3, "abc..."],
    [" \t\r\n ", 4, ""],
    ["ok😀done", 3, "ok..."],
    ["abc", 0, "..."],
    ["", 0, ""],
  ] as const)("previews %j with a limit of %i", (text, max, expected) => {
    expect(preview(text, max)).toBe(expected);
  });
});

describe("peekSections active progress", () => {
  const now = 7000;

  it("explains why a queued run is waiting without a duration or activity", () => {
    expect(liveSection(active({ status: "queued" }), PEEK_ACTIVITY_COUNT, now)).toBe(
      `### worker (session session-1): queued\n\nTask: Inspect the code\n\nWaiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once.`,
    );
  });

  it.each([
    [15_000, "15s", "16s"],
    [61_000, "1m1s", "1m2s"],
    [3_661_000, "1h1m", "1h1m"],
  ] as const)(
    "reports %i quiet milliseconds as %s between elapsed time and turns",
    (quietMs, quiet, elapsed) => {
      const current = active({
        startedAt: 1000,
        usage: { ...emptyUsage(), turns: 2, contextTokens: 1500 },
      });
      current.lastEventAt = 2000;

      expect(liveSection(current, PEEK_ACTIVITY_COUNT, current.lastEventAt + quietMs)).toBe(
        `### worker (session session-1): running, for ${elapsed}, quiet for ${quiet}, 2 turns, context 1.5k tokens\n\nTask: Inspect the code`,
      );
    },
  );

  it.each([
    { status: "running", lastEventAt: now, quietMs: 14_999 },
    { status: "queued", lastEventAt: now, quietMs: 15_000 },
    { status: "running", lastEventAt: undefined, quietMs: 15_000 },
  ] as const)(
    "omits quiet time for $status with lastEventAt=$lastEventAt after $quietMs ms",
    ({ status, lastEventAt, quietMs }) => {
      const current = active({ status, startedAt: 1000 });
      current.lastEventAt = lastEventAt;

      expect(liveSection(current, PEEK_ACTIVITY_COUNT, now + quietMs)).not.toContain("quiet for");
    },
  );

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
    expect(liveSection(current, PEEK_ACTIVITY_COUNT, now)).toBe(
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

  it.each([1, 3, PEEK_ACTIVITY_COUNT, 20])(
    "keeps the last %i activity items in chronological order",
    (limit) => {
      const total = PEEK_ACTIVITY_COUNT + 2;
      const current = active({
        items: Array.from({ length: total }, (_, index) => ({
          type: "text",
          text: `entry-${index}`,
        })),
      });
      const count = Math.min(limit, total);
      const text = liveSection(current, limit, now);
      expect(text).toContain(`Recent activity (last ${count} of ${total}, oldest first):`);
      expect(text.split("\n").filter((line) => line.startsWith("- said:"))).toEqual(
        Array.from({ length: count }, (_, index) => `- said: entry-${total - count + index}`),
      );
      expect(current.run.items).toHaveLength(total);
    },
  );

  it.each([false, true])(
    "keeps running output and tails finished output at whole code points, isError=%s",
    (isError) => {
      const tail = `${"😀".repeat(299)}Z`;
      const output = ` \nold output\n${tail}\n `;
      const current = active({ items: [{ type: "toolCall", id: "call", name: "bash", args: {} }] });
      current.tools.set("call", { startedAt: 2000, output });
      expect(liveSection(current, PEEK_ACTIVITY_COUNT, now)).toContain(
        `- bash {}: running for 5s\n    old output\n    ${tail}`,
      );
      current.tools.set("call", { startedAt: 2000, endedAt: 5000, isError, output });
      expect(liveSection(current, PEEK_ACTIVITY_COUNT, now)).toBe(
        `### worker (session session-1): running\n\nTask: Inspect the code\n\nRecent activity (last 1 of 1, oldest first):\n- bash {}: ${isError ? "failed" : "done"} in 3s\n    ...${tail}`,
      );
    },
  );

  it.each(["short output", "😀".repeat(300)])(
    "preserves finished output within the tail limit (%#)",
    (output) => {
      const current = active({ items: [{ type: "toolCall", id: "call", name: "bash", args: {} }] });
      current.tools.set("call", { startedAt: 2000, endedAt: 5000, output: ` \n${output}\n ` });
      expect(liveSection(current, PEEK_ACTIVITY_COUNT, now)).toContain(
        `- bash {}: done in 3s\n    ${output}`,
      );
    },
  );
});

describe("peekSections", () => {
  const now = 7000;

  it("returns no sections when no sessions are requested", () => {
    expect(peekSections(stub<SubagentRegistry>({}), [], PEEK_ACTIVITY_COUNT, now).sections).toEqual(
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

    expect(peekSections(registry, ["session-1"], 1, now).sections).toEqual([
      "### worker (session session-1): running, for 6s\n\nTask: Inspect the code\n\nRecent activity (last 1 of 2, oldest first):\n- said: Latest activity",
    ]);
  });

  it.each(["done", "failed", "aborted"] as const)(
    "reports a finished run with status %s instead of its result or idle state",
    (status) => {
      const last = run({ status, output: "Finished answer", error: "Failure detail" });
      const registry = stub<SubagentRegistry>({
        activeRun: () => undefined,
        lastRun: () => ({ record: last }),
        specs: () => [spec({ id: "session-1", name: "worker" })],
      });

      expect(peekSections(registry, ["session-1"], PEEK_ACTIVITY_COUNT, now).sections).toEqual([
        `### worker (session session-1): ${status}\n\nFinished. Its result arrives as a follow-up message, or subagent_control wait returns it.`,
      ]);
    },
  );

  it("keeps requested order across missing, idle and finished sessions", () => {
    const last = run({ session: "finished", name: "reviewer" });
    const registry = stub<SubagentRegistry>({
      activeRun: () => undefined,
      lastRun: (id) => (id === last.session ? { record: last } : undefined),
      specs: () => [spec({ id: "finished", name: "reviewer" }), spec({ id: "idle" })],
    });

    expect(
      peekSections(registry, ["missing", "idle", "finished"], PEEK_ACTIVITY_COUNT, now).sections,
    ).toEqual([
      "### session missing: no such session",
      "### scout (session idle): idle\n\nNo run activity is available. Continue this session with subagent.",
      "### reviewer (session finished): done\n\nFinished. Its result arrives as a follow-up message, or subagent_control wait returns it.",
    ]);
  });
});

describe("listSessions", () => {
  it("returns no lines for an empty registry", () => {
    expect(listSessions(stub<SubagentRegistry>({ specs: () => [] })).lines).toEqual([]);
  });

  it.each(["queued", "running"] as const)(
    "lists %s, previously finished and unused sessions with their scopes and latest tasks",
    (status) => {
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

      expect(listSessions(registry).lines).toEqual([
        `- session-1 worker: ${status} [agent researcher, openai/unique, low, 2 tools, role] — Inspect the code`,
        "- session-2 reviewer: idle (last: failed) [openai/unique, low, 1 tools] — Review results",
        "- session-3 scout: idle [0 tools]",
      ]);
    },
  );

  it.each([
    { ranMs: undefined, total: 0, facts: "done" },
    { ranMs: 61_000, total: 0, facts: "done, 1m1s" },
    { ranMs: undefined, total: 0.126, facts: "done, $0.13" },
    { ranMs: 61_000, total: 0.1, facts: "done, 1m1s, $0.10" },
  ])("lists an idle session with duration=$ranMs and cost=$total", ({ ranMs, total, facts }) => {
    const usage = emptyUsage();
    usage.cost.total = total;
    const registry = stub<SubagentRegistry>({
      activeRun: () => undefined,
      lastRun: () => ({ record: run({ usage }), ranMs }),
      specs: () => [spec({ id: "session-1", name: "worker" })],
    });

    expect(listSessions(registry).lines).toEqual([
      `- session-1 worker: idle (last: ${facts}) [openai/unique, low, 1 tools] — Inspect the code`,
    ]);
  });

  it.each([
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
  ])(
    "preserves request order, deduplicates, and reports unknown sessions for $sessions",
    ({ sessions, expected }) => {
      const registry = stub<SubagentRegistry>({
        activeRun: () => undefined,
        lastRun: () => undefined,
        specs: () => [
          spec({ id: "first" }),
          spec({ id: "second", name: "reviewer" }),
          spec({ id: "third", name: "worker" }),
        ],
      });

      expect(listSessions(registry, sessions).lines).toEqual(expected);
    },
  );

  it.each([
    { task: " \tReview\n results ", expected: "Review results" },
    { task: ` \t${"x".repeat(80)}\n `, expected: "x".repeat(80) },
    { task: ` \t${"x".repeat(81)}\n `, expected: `${"x".repeat(80)}...` },
  ])("normalizes and limits the last task preview to 80 characters (%#)", ({ task, expected }) => {
    const registry = stub<SubagentRegistry>({
      activeRun: () => undefined,
      lastRun: () => ({ record: run({ session: "saved-id", task }) }),
      specs: () => [spec()],
    });

    expect(listSessions(registry).lines).toEqual([
      `- saved-id scout: idle (last: done) [openai/unique, low, 1 tools] — ${expected}`,
    ]);
  });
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

    expect(
      [queued, starting, runningTool, quietText, failedLastTool].map((item) =>
        formatActiveManifestLine(item, now),
      ),
    ).toEqual([
      `- scout (session s-queued) queued — waiting for a free slot; at most ${MAX_CONCURRENT_RUNS} runs work at once`,
      "- worker (session s-start) running, for 5s",
      '- tester (session s-tool) running, for 45s, 3 turns — bash {"command":"npm test"} (running for 12s)',
      "- reviewer (session s-quiet) running, for 40s, quiet for 20s, 1 turn — said: Checking edge cases",
      '- fixer (session s-fail) running, for 10s — bash {"command":"npm run lint"} (failed in 2s)',
    ]);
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
    expect(rendered).toBe(
      `[output A d1 #2]\n${rawFirst}\n\n[output B d1 — partial, not final #2]\n${rawSecond}`,
    );
  });

  it("omits numeric heading suffixes when no body line matches an output heading", () => {
    const body = "OK\n[output example]\n### fake (session 0): running\nNo such session: missing.";
    expect(
      renderAttributedBodies([{ session: "A", dispatchId: "d1", partial: false, text: body }]),
    ).toBe(`[output A d1]\n${body}`);
  });

  it("shares the 50 KiB cap across failed error text and partial output in both channels", () => {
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
    expect(direct.line).toBe(
      `- worker (session session-1, dispatchId d1) failed — Error: ${error}`,
    );
    expect(direct.body).toEqual({
      session: "session-1",
      dispatchId: "d1",
      partial: true,
      text: `${fits}\n\n[Output truncated: 4 bytes omitted. Continue session session-1 to ask for the rest.]`,
    });
    expect(projectWaitRun(record)).toEqual({
      dispatchId: "d1",
      session: "session-1",
      name: "worker",
      status: "failed",
      error: "OUTPUT_TOKEN_LIMIT",
      message: error,
      partialOutput: fits,
      truncated: true,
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
    expect(result.allFailed).toBe(false);
    expect(result.structuredSessions).toEqual([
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
