import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type KeybindingHints, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, MouseRegion, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { before, beforeEach, describe, it, mock } from "node:test";
import { formatRunGlance, formatToolCall, renderResultCard, renderRuns } from "./cards.ts";
import { formatTokens } from "../../core/text.ts";
import type { RunRecord } from "../run.ts";
import { emptyUsage } from "../usage.ts";
import { stub, usage } from "../../fixtures.testing.ts";
import "../../setup.testing.ts";

before(() => initTheme("dark", false));
beforeEach(() => {
  fg.mock.resetCalls();
  bg.mock.resetCalls();
});

const fg = mock.fn<Theme["fg"]>((_color, text) => text);
const bg = mock.fn<Theme["bg"]>((_color, text) => text);
const theme = stub<Theme>({
  fg,
  bg,
  bold: (text) => text,
});

const hints: KeybindingHints = {
  keyHint: (id, description) => `<${id}> ${description}`,
  keyText: (id) => `<${id}>`,
};

const mouse: TuiMouseEvent = {
  type: "click",
  button: "left",
  x: 5,
  y: 4,
  screenX: 5,
  screenY: 4,
  width: 160,
  height: 40,
  shift: false,
  alt: false,
  ctrl: false,
};

function region(card: Component): MouseRegion {
  assert(card instanceof Box);
  assert.equal(card.children.length, 1);
  const child = card.children[0];
  assert(child instanceof MouseRegion);
  return child;
}

function run(index = 0, overrides: Partial<RunRecord> = {}): RunRecord {
  const output = `answer-${index}\nsecond line\nthird line\nfourth line`;
  return {
    session: `session-${index}`,
    name: `worker-${index}`,
    task: `task-${index}`,
    status: "done",
    model: "openai/unique",
    thinking: "high",
    cwd: "/workspace",
    tools: ["read", "bash"],
    output,
    items: [
      ...Array.from({ length: 11 }, (_, i) => ({
        type: "toolCall" as const,
        id: `call-${i}`,
        name: "bash",
        args: { command: `command-${i};` },
      })),
      { type: "text", text: output },
    ],
    usage: { ...usage(), turns: 1, contextTokens: 100 },
    ...overrides,
  };
}

function rendered(runs: RunRecord[], expanded: boolean): string {
  return renderRuns(runs, expanded, theme, hints)
    .render(160)
    .map((line) => stripVTControlCharacters(line).trimEnd())
    .join("\n");
}

describe("formatTokens", () => {
  for (const [count, expected] of [
    [0, "0"],
    [999, "999"],
    [1000, "1.0k"],
    [9999, "10.0k"],
    [10000, "10k"],
    [999999, "1000k"],
    [1000000, "1.0M"],
  ] as const) {
    it(`formats ${count} tokens as ${expected}`, () => {
      assert.equal(formatTokens(count), expected);
    });
  }
});

describe("formatRunGlance", () => {
  for (const [model, thinking, expected] of [
    ["openai/unique", "high", "unique (high)"],
    ["openrouter/vendor/model", undefined, "vendor/model"],
    ["unique", undefined, "unique"],
    ["unique", "off", "unique (off)"],
    ["openai/unique", "", "unique"],
    [undefined, undefined, ""],
    [undefined, "high", ""],
  ] as const) {
    it(`formats model=${model}, thinking=${thinking} as ${expected}`, () => {
      assert.equal(formatRunGlance(emptyUsage(), model, thinking), expected);
    });
  }

  it("orders model, turns, cost and context with middle-dot separators", () => {
    assert.equal(
      formatRunGlance({ ...usage(), turns: 2, contextTokens: 1500 }, "openai/unique", "high"),
      "unique (high) · 2 turns · $10.00 · ctx:1.5k",
    );
  });

  it("omits zero counters and token usage outside the glance", () => {
    assert.equal(formatRunGlance(emptyUsage()), "");
    assert.equal(
      formatRunGlance({ ...usage(), turns: 0, contextTokens: 0, cost: emptyUsage().cost }),
      "",
    );
  });

  for (const [total, expected] of [
    [1, "1.00"],
    [1.236, "1.24"],
    [0.004, "0.00"],
  ] as const) {
    it(`formats nonzero cost ${total} with two decimals`, () => {
      const stats = emptyUsage();
      assert.equal(formatRunGlance({ ...stats, cost: { ...stats.cost, total } }), `$${expected}`);
    });
  }

  for (const [turns, contextTokens, expected] of [
    [1, 0, "1 turn"],
    [2, 100, "2 turns · ctx:100"],
    [0, 1500, "ctx:1.5k"],
    [3, 10000, "3 turns · ctx:10k"],
    [0, 1000000, "ctx:1.0M"],
  ] as const) {
    it(`formats ${turns} turns and ${contextTokens} context tokens`, () => {
      assert.equal(formatRunGlance({ ...emptyUsage(), turns, contextTokens }), expected);
    });
  }
});

describe("formatToolCall", () => {
  for (const [name, args, expected] of [
    ["bash", { command: "echo hi" }, "$ echo hi"],
    ["powershell", { command: "Get-Date" }, "$ Get-Date"],
    ["read", { path: "/work/file.ts", offset: 2, limit: 3 }, "read /work/file.ts:2-4"],
    ["read", { file_path: "/work/legacy.ts" }, "read /work/legacy.ts"],
    ["write", { path: "/work/file.ts", content: "one\ntwo" }, "write /work/file.ts (2 lines)"],
    ["edit", { path: "/work/file.ts" }, "edit /work/file.ts"],
    ["ls", {}, "ls ."],
    ["find", { pattern: "*.ts", path: "/work" }, "find *.ts in /work"],
    ["grep", { pattern: "hello", path: "/work" }, "grep /hello/ in /work"],
    ["custom", { key: "value" }, 'custom {"key":"value"}'],
  ] satisfies Array<[string, Record<string, unknown>, string]>) {
    it(`formats ${name} arguments`, () => {
      assert.equal(formatToolCall(name, args, theme.fg), expected);
    });
  }

  it("shortens home paths and truncates long command and custom argument previews", () => {
    assert.equal(
      formatToolCall("read", { path: `${homedir()}/file.ts` }, theme.fg),
      "read ~/file.ts",
    );
    for (const name of ["bash", "powershell"]) {
      assert.equal(
        formatToolCall(name, { command: "x".repeat(61) }, theme.fg),
        `$ ${"x".repeat(60)}...`,
      );
    }
    const args = { key: "x".repeat(60) };
    assert.equal(
      formatToolCall("custom", args, theme.fg),
      `custom ${JSON.stringify(args).slice(0, 50)}...`,
    );
  });
});

describe("renderRuns", () => {
  for (const [path, expected] of [
    [homedir(), "~"],
    [`${homedir()}/project`, "~/project"],
    [
      `${homedir()}\\project`,
      process.platform === "win32" ? "~\\project" : `${homedir()}\\project`,
    ],
    [`${homedir()}-other/project`, `${homedir()}-other/project`],
  ] as const) {
    it(`preserves directory boundaries in cwd and tool paths: ${path}`, () => {
      assert.ok(rendered([run(0, { cwd: path })], true).includes(`Cwd: ${expected}\n`));
      assert.equal(formatToolCall("read", { path }, theme.fg), `read ${expected}`);
    });
  }

  for (const { count, expanded } of [
    { count: 1, expanded: false },
    { count: 1, expanded: true },
    { count: 2, expanded: false },
    { count: 2, expanded: true },
  ]) {
    it(`renders ${count} run(s), expanded=${expanded}`, () => {
      const text = rendered(
        Array.from({ length: count }, (_, i) => run(i)),
        expanded,
      );
      for (let i = 0; i < count; i++) {
        assert.ok(text.includes(`worker-${i}`));
        assert.ok(text.includes(`session-${i}`));
        assert.ok(text.includes(`answer-${i}`));
        if (expanded) assert.ok(text.includes(`task-${i}`));
        else assert.ok(!text.includes(`task-${i}`));
      }
      assert.ok(text.includes("↑"));
      if (count === 1 || expanded) assert.ok(text.includes("openai/unique (high)"));
      if (expanded) {
        assert.ok(text.includes("command-0;"));
        assert.ok(text.includes("fourth line"));
        assert.ok(!text.includes("earlier items"));
      } else {
        const skipped = count === 1 ? 2 : 7;
        assert.ok(text.includes(`${skipped} earlier items`));
        assert.ok(text.includes(`command-${skipped};`));
        assert.ok(!text.includes(`command-${skipped - 1};`));
        assert.ok(text.includes("third line"));
        assert.ok(!text.includes("fourth line"));
        assert.ok(text.includes("<app.tools.expand> to expand"));
      }
      if (count > 1) {
        assert.ok(text.includes("2/2 succeeded"));
        assert.ok(text.includes("Total: 2 turns ↑20 ↓40 R60 W80 $20.0000"));
      } else {
        assert.ok(text.includes("ctx:100 openai/unique (high)"));
      }
    });
  }

  for (const [model, thinking, runUsage, footer] of [
    [
      "openai/unique",
      undefined,
      { ...usage(), turns: 2, contextTokens: 1500 },
      "2 turns ↑10 ↓20 R30 W40 $10.0000 ctx:1.5k openai/unique",
    ],
    [undefined, undefined, { ...emptyUsage(), turns: 1 }, "1 turn"],
    ["openai/unique", "high", emptyUsage(), "openai/unique (high)"],
    ["openai/unique", undefined, emptyUsage(), "openai/unique"],
    [undefined, undefined, emptyUsage(), undefined],
    [undefined, "high", emptyUsage(), undefined],
  ] as const) {
    it(`renders the usage footer for model=${model}, thinking=${thinking} (${footer})`, () => {
      const text = rendered(
        [run(0, { model, thinking, usage: runUsage, items: [], output: "" })],
        false,
      );
      const [, ...body] = text.split("\n");
      assert.deepEqual(body, footer === undefined ? ["(no output)"] : ["(no output)", footer]);
    });
  }

  it("shows queued dispatch fields in order with muted labels and dim values", () => {
    const record = run(0, {
      status: "queued",
      task: "Inspect the entire workspace\nReport all findings",
      cwd: `${homedir()}/project`,
      role: "Inspect only",
      agent: "researcher",
      items: [],
      output: "",
      usage: emptyUsage(),
    });
    const fields = [
      ["Task", record.task],
      ["Agent", "researcher"],
      ["Model", "openai/unique (high)"],
      ["Cwd", "~/project"],
      ["Tools", "read, bash"],
      ["Role", "Inspect only"],
    ];
    const text = rendered([record], true);
    assert.ok(text.includes(fields.map(([label, value]) => `${label}: ${value}`).join("\n")));
    for (const [label, value] of fields) {
      assert.ok(
        fg.mock.calls.some(({ arguments: args }) =>
          isDeepStrictEqual(args, ["muted", `${label}: `]),
        ),
      );
      assert.ok(
        fg.mock.calls.some(({ arguments: args }) => isDeepStrictEqual(args, ["dim", value])),
      );
    }
    assert.ok(text.includes("(queued...)\nopenai/unique (high)"));
  });

  for (const agent of [undefined, ""]) {
    it(`omits the agent field when no agent is named: ${JSON.stringify(agent)}`, () => {
      assert.doesNotMatch(rendered([run(0, { agent })], true), /^Agent:/m);
    });
  }

  it("shows none for an empty tool scope and preserves paths outside home", () => {
    assert.ok(rendered([run(0, { tools: [] })], true).includes("Cwd: /workspace\nTools: none"));
  });

  for (const { model, thinking, expected } of [
    { model: "openai/unique", thinking: undefined, expected: ["Model: openai/unique"] },
    { model: undefined, thinking: "high", expected: [] },
  ] as const) {
    it(`shows the model field only when present, model=${model}, thinking=${thinking}`, () => {
      const lines = rendered([run(0, { model, thinking })], true).split("\n");
      assert.deepEqual(
        lines.filter((line) => line.startsWith("Model:")),
        expected,
      );
    });
  }

  for (const { role, expected } of [
    { role: undefined, expected: [] },
    { role: "", expected: [] },
    { role: "Inspect only", expected: ["Role: Inspect only"] },
  ]) {
    it(`shows only populated optional fields: ${expected}`, () => {
      const lines = rendered([run(0, { role })], true).split("\n");
      assert.deepEqual(
        lines.filter((line) => /^Role:/.test(line)),
        expected,
      );
    });
  }

  for (const count of [1, 2]) {
    it(`hides dispatch fields in collapsed cards with ${count} run(s)`, () => {
      const records = Array.from({ length: count }, (_, index) =>
        run(index, { agent: "researcher", role: "Inspect only" }),
      );
      assert.doesNotMatch(rendered(records, false), /^(Task|Agent|Model|Cwd|Tools|Role):/m);
    });
  }

  for (const status of ["queued", "running"] as const) {
    it(`expands every run while one is ${status} and defers totals until completion`, () => {
      const records = [
        run(0, { agent: "researcher" }),
        run(1, { agent: "reviewer", status, items: [], output: "", usage: emptyUsage() }),
      ];
      const text = rendered(records, true);
      assert.ok(text.includes(`1/2 done, 1 ${status}`));
      assert.ok(text.includes(`(${status}...)`));
      assert.equal(text.match(/^Task: /gm)?.length, records.length);
      for (const record of records) {
        assert.ok(text.includes(rendered([record], true)));
        assert.ok(text.includes(`Agent: ${record.agent}\nModel:`));
      }
      assert.ok(text.includes("command-0;"));
      assert.ok(text.includes("fourth line"));
      assert.ok(!text.includes("earlier items"));
      assert.ok(!text.includes("Total:"));

      const collapsed = rendered(records, false);
      assert.ok(collapsed.includes(`1/2 done, 1 ${status}`));
      assert.ok(collapsed.includes(`(${status}...)`));
      assert.doesNotMatch(collapsed, /^(Task|Agent|Model|Cwd|Tools|Role|Total):/m);
      assert.ok(collapsed.includes("7 earlier items"));
      assert.ok(!collapsed.includes("fourth line"));

      const completed = rendered([records[0], run(1)], true);
      assert.ok(completed.includes("2/2 succeeded"));
      assert.ok(completed.includes("Total: 2 turns ↑20 ↓40 R60 W80 $20.0000"));
    });
  }

  for (const status of ["running", "queued", "done"] as const) {
    it(`omits the redundant background label for ${status}`, () => {
      for (const expanded of [false, true]) {
        assert.doesNotMatch(rendered([run(0, { status })], expanded), /\bbg\b/);
      }
    });
  }

  for (const { statuses, header } of [
    { statuses: ["running", "running"], header: "0/2 done, 2 running" },
    { statuses: ["queued", "queued"], header: "0/2 done, 2 queued" },
    { statuses: ["running", "queued"], header: "0/2 done, 1 running, 1 queued" },
    {
      statuses: ["done", "failed", "aborted", "running", "queued"],
      header: "3/5 done, 1 running, 1 queued",
    },
  ] as const) {
    it(`shows pending multi-run header ${header}`, () => {
      const records = statuses.map((status, index) => run(index, { status }));
      for (const expanded of [false, true]) {
        assert.equal(rendered(records, expanded).split("\n")[0], `⏳ subagents ${header}`);
      }
    });
  }

  for (const expanded of [false, true]) {
    it(`shows failure details and empty running output, expanded=${expanded}`, () => {
      const failed = rendered(
        [
          run(0, { status: "failed", error: "Provider unavailable", items: [], output: "" }),
          run(1, { status: "aborted" }),
        ],
        expanded,
      );
      assert.ok(failed.includes("0/2 succeeded"));
      assert.ok(failed.includes("[failed]"));
      assert.ok(failed.includes("[aborted]"));
      assert.ok(failed.includes("Provider unavailable"));
      assert.ok(failed.includes("(no output)"));
      assert.ok(
        rendered([run(0, { status: "running", items: [], output: "" })], expanded).includes(
          "(running...)",
        ),
      );
    });
  }
});

describe("renderResultCard", () => {
  it("uses the caller's expand hint in a collapsed card", () => {
    const card = renderResultCard([run()], false, 2, theme, hints);
    assert.ok(card.render(mouse.width).join("\n").includes("<app.tools.expand> to expand"));
  });

  it("sanitizes inline fields and escapes controls in expanded text", () => {
    const dangerous = "\u001b[31m\u202e";
    const record = run(0, {
      name: `name${dangerous}end`,
      task: `task${dangerous}end`,
      status: "failed",
      error: "bad\u0007",
      items: [
        { type: "toolCall", id: "call", name: "bash", args: { command: `echo${dangerous}end` } },
      ],
      output: "",
      usage: emptyUsage(),
    });
    for (const expanded of [false, true]) {
      const text = renderResultCard([record], expanded, 0, theme, hints).render(160).join("\n");
      assert.ok(!text.includes("\u001b[31m"));
      assert.ok(!text.includes("\u202e"));
      assert.ok(!text.includes("\u0007"));
      assert.ok(text.includes("nameend"));
      assert.ok(text.includes("echoend"));
      assert.ok(text.includes("bad\\u0007"));
      if (expanded) assert.ok(text.includes("task\\u001b[31m\\u202eend"));
    }
  });

  for (const [statuses, background] of [
    [["done"], "toolSuccessBg"],
    [["failed"], "toolErrorBg"],
    [["aborted"], "toolErrorBg"],
    [["queued"], "toolPendingBg"],
    [["running"], "toolPendingBg"],
    [["done", "done"], "toolSuccessBg"],
    [["done", "failed"], "toolErrorBg"],
    [["aborted", "done"], "toolErrorBg"],
    [["failed", "aborted"], "toolErrorBg"],
    [["done", "queued"], "toolPendingBg"],
    [["running", "done"], "toolPendingBg"],
    [["failed", "running"], "toolPendingBg"],
    [["queued", "aborted"], "toolPendingBg"],
  ] as const) {
    it(`uses ${statuses} background ${background}`, () => {
      const card = renderResultCard(
        statuses.map((status, index) => run(index, { status })),
        false,
        2,
        theme,
        hints,
      );
      card.render(mouse.width);
      assert.ok(
        bg.mock.calls.some(
          ({ arguments: [key, text] }) => key === background && typeof text === "string",
        ),
      );
      assert.deepEqual(
        new Set(bg.mock.calls.map(({ arguments: [key] }) => key)),
        new Set([background]),
      );
    });
  }

  for (const expanded of [false, true]) {
    it(`toggles on left click from expanded=${expanded} and back again`, () => {
      const card = renderResultCard([run()], expanded, 2, theme, hints);
      const before = card.render(mouse.width);
      assert.equal(before.join("\n").includes("to expand"), !expanded);
      assert.equal(before.join("\n").includes("Task: task-0"), expanded);

      assert.deepEqual(region(card).handleMouse(mouse), { handled: true });
      const after = card.render(mouse.width);
      assert.equal(after.join("\n").includes("to expand"), expanded);
      assert.equal(after.join("\n").includes("Task: task-0"), !expanded);
      assert.notDeepEqual(after, before);

      assert.deepEqual(region(card).handleMouse(mouse), { handled: true });
      assert.deepEqual(card.render(mouse.width), before);
    });
  }

  for (const expanded of [false, true]) {
    it(`remembers clicks by array identity until expanded=${expanded} changes`, () => {
      const runs = [run(), run(1)];
      const card = renderResultCard(runs, expanded, 2, theme, hints);
      const before = card.render(mouse.width);
      for (const record of runs) {
        assert.equal(before.join("\n").includes(`Task: ${record.task}`), expanded);
      }
      assert.deepEqual(region(card).handleMouse(mouse), { handled: true });
      const after = card.render(mouse.width);
      assert.notDeepEqual(after, before);
      for (const record of runs) {
        assert.equal(after.join("\n").includes(`Task: ${record.task}`), !expanded);
      }

      card.invalidate();
      assert.deepEqual(card.render(mouse.width), after);
      assert.deepEqual(
        renderResultCard(runs, expanded, 2, theme, hints).render(mouse.width),
        after,
      );

      assert.deepEqual(
        renderResultCard(runs, !expanded, 2, theme, hints).render(mouse.width),
        after,
      );
      assert.deepEqual(
        renderResultCard(runs, expanded, 2, theme, hints).render(mouse.width),
        before,
      );
    });
  }

  for (const expanded of [false, true]) {
    it(`isolates distinct arrays sharing a run with expanded=${expanded}`, () => {
      const record = run();
      const runs = [record];
      const card = renderResultCard(runs, expanded, 2, theme, hints);
      const before = card.render(mouse.width);
      assert.deepEqual(region(card).handleMouse(mouse), { handled: true });
      const after = card.render(mouse.width);

      const otherRuns = [record];
      const other = renderResultCard(otherRuns, expanded, 2, theme, hints);
      assert.deepEqual(other.render(mouse.width), before);
      assert.deepEqual(region(other).handleMouse(mouse), { handled: true });
      assert.deepEqual(other.render(mouse.width), after);
      assert.deepEqual(region(other).handleMouse(mouse), { handled: true });
      assert.deepEqual(other.render(mouse.width), before);
      assert.deepEqual(
        renderResultCard(runs, expanded, 2, theme, hints).render(mouse.width),
        after,
      );

      assert.deepEqual(
        renderResultCard(otherRuns, !expanded, 2, theme, hints).render(mouse.width),
        after,
      );
      assert.deepEqual(
        renderResultCard(otherRuns, expanded, 2, theme, hints).render(mouse.width),
        before,
      );
      assert.deepEqual(
        renderResultCard(runs, expanded, 2, theme, hints).render(mouse.width),
        after,
      );
    });
  }

  for (const [type, button] of [
    ["click", "right"],
    ["move", "left"],
    ["wheel", "left"],
  ] as const) {
    it(`ignores ${type} events with the ${button} button`, () => {
      const card = renderResultCard([run()], false, 2, theme, hints);
      const before = card.render(mouse.width);
      assert.equal(region(card).handleMouse({ ...mouse, type, button }), undefined);
      assert.deepEqual(card.render(mouse.width), before);
    });
  }

  for (const outputPad of [0, 2, 4]) {
    it(`uses outputPad=${outputPad} as horizontal padding and one blank row above and below`, () => {
      const card = renderResultCard([run()], false, outputPad, theme, hints);
      const lines = card.render(mouse.width).map(stripVTControlCharacters);
      assert.equal(lines[0].trim(), "");
      assert.equal(lines.at(-1)?.trim(), "");
      assert.equal(
        lines.every((line) => line.startsWith(" ".repeat(outputPad))),
        true,
      );
      assert.match(lines[1], new RegExp(`^ {${outputPad}}✓ worker-0`));
    });
  }
});
