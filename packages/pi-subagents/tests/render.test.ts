import assert from "node:assert/strict";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, MouseRegion, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  formatRunGlance,
  formatTokens,
  formatToolCall,
  renderResultCard,
  renderRuns,
} from "../src/render.js";
import type { RunRecord } from "../src/runner.js";
import { emptyUsage } from "../src/usage.js";
import { stub, usage } from "./fixtures.js";

beforeAll(() => initTheme("dark", false));

const theme = stub<Theme>({
  fg: vi.fn<Theme["fg"]>((_color, text) => text),
  bg: vi.fn<Theme["bg"]>((_color, text) => text),
  bold: (text) => text,
});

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
  expect(card.children).toHaveLength(1);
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
  return renderRuns(runs, expanded, theme)
    .render(160)
    .map((line) => stripVTControlCharacters(line).trimEnd())
    .join("\n");
}

describe("formatTokens", () => {
  it.each([
    [0, "0"],
    [999, "999"],
    [1000, "1.0k"],
    [9999, "10.0k"],
    [10000, "10k"],
    [999999, "1000k"],
    [1000000, "1.0M"],
  ] as const)("formats %i tokens as %s", (count, expected) => {
    expect(formatTokens(count)).toBe(expected);
  });
});

describe("formatRunGlance", () => {
  it.each([
    ["openai/unique", "high", "unique (high)"],
    ["openrouter/vendor/model", undefined, "vendor/model"],
    ["unique", undefined, "unique"],
    ["unique", "off", "unique (off)"],
    ["openai/unique", "", "unique"],
    [undefined, undefined, ""],
    [undefined, "high", ""],
  ])("formats model=%s, thinking=%s as %s", (model, thinking, expected) => {
    expect(formatRunGlance(emptyUsage(), model, thinking)).toBe(expected);
  });

  it("orders model, turns, cost and context with middle-dot separators", () => {
    expect(
      formatRunGlance({ ...usage(), turns: 2, contextTokens: 1500 }, "openai/unique", "high"),
    ).toBe("unique (high) · 2 turns · $10.00 · ctx:1.5k");
  });

  it("omits zero counters and token usage outside the glance", () => {
    expect(formatRunGlance(emptyUsage())).toBe("");
    expect(
      formatRunGlance({ ...usage(), turns: 0, contextTokens: 0, cost: emptyUsage().cost }),
    ).toBe("");
  });

  it.each([
    [1, "1.00"],
    [1.236, "1.24"],
    [0.004, "0.00"],
  ])("formats nonzero cost %s with two decimals", (total, expected) => {
    const stats = emptyUsage();
    expect(formatRunGlance({ ...stats, cost: { ...stats.cost, total } })).toBe(`$${expected}`);
  });

  it.each([
    [1, 0, "1 turn"],
    [2, 100, "2 turns · ctx:100"],
    [0, 1500, "ctx:1.5k"],
    [3, 10000, "3 turns · ctx:10k"],
    [0, 1000000, "ctx:1.0M"],
  ])("formats %i turns and %i context tokens", (turns, contextTokens, expected) => {
    expect(formatRunGlance({ ...emptyUsage(), turns, contextTokens })).toBe(expected);
  });
});

describe("formatToolCall", () => {
  it.each([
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
  ] satisfies Array<[string, Record<string, unknown>, string]>)(
    "formats %s arguments",
    (name, args, expected) => {
      expect(formatToolCall(name, args, theme.fg)).toBe(expected);
    },
  );

  it("shortens home paths and truncates long command and custom argument previews", () => {
    expect(formatToolCall("read", { path: `${homedir()}/file.ts` }, theme.fg)).toBe(
      "read ~/file.ts",
    );
    for (const name of ["bash", "powershell"]) {
      expect(formatToolCall(name, { command: "x".repeat(61) }, theme.fg)).toBe(
        `$ ${"x".repeat(60)}...`,
      );
    }
    const args = { key: "x".repeat(60) };
    expect(formatToolCall("custom", args, theme.fg)).toBe(
      `custom ${JSON.stringify(args).slice(0, 50)}...`,
    );
  });
});

describe("renderRuns", () => {
  it.each([
    [homedir(), "~"],
    [`${homedir()}/project`, "~/project"],
    [
      `${homedir()}\\project`,
      process.platform === "win32" ? "~\\project" : `${homedir()}\\project`,
    ],
    [`${homedir()}-other/project`, `${homedir()}-other/project`],
  ])("preserves directory boundaries in cwd and tool paths: %s", (path, expected) => {
    expect(rendered([run(0, { cwd: path })], true)).toContain(`Cwd: ${expected}\n`);
    expect(formatToolCall("read", { path }, theme.fg)).toBe(`read ${expected}`);
  });

  it.each([
    { count: 1, expanded: false },
    { count: 1, expanded: true },
    { count: 2, expanded: false },
    { count: 2, expanded: true },
  ])("renders $count run(s), expanded=$expanded", ({ count, expanded }) => {
    const text = rendered(
      Array.from({ length: count }, (_, i) => run(i)),
      expanded,
    );
    for (let i = 0; i < count; i++) {
      expect(text).toContain(`worker-${i}`);
      expect(text).toContain(`session-${i}`);
      expect(text).toContain(`answer-${i}`);
      if (expanded) expect(text).toContain(`task-${i}`);
      else expect(text).not.toContain(`task-${i}`);
    }
    expect(text).toContain("↑");
    if (count === 1 || expanded) expect(text).toContain("openai/unique (high)");
    if (expanded) {
      expect(text).toContain("command-0;");
      expect(text).toContain("fourth line");
      expect(text).not.toContain("earlier items");
    } else {
      const skipped = count === 1 ? 2 : 7;
      expect(text).toContain(`${skipped} earlier items`);
      expect(text).toContain(`command-${skipped};`);
      expect(text).not.toContain(`command-${skipped - 1};`);
      expect(text).toContain("third line");
      expect(text).not.toContain("fourth line");
      expect(text).toContain("to expand");
    }
    if (count > 1) {
      expect(text).toContain("2/2 succeeded");
      expect(text).toContain("Total: 2 turns ↑20 ↓40 R60 W80 $20.0000");
    } else {
      expect(text).toContain("ctx:100 openai/unique (high)");
    }
  });

  it.each([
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
  ] as const)(
    "renders the usage footer for model=%s, thinking=%s (%#)",
    (model, thinking, usage, footer) => {
      const text = rendered([run(0, { model, thinking, usage, items: [], output: "" })], false);
      const [, ...body] = text.split("\n");
      expect(body).toEqual(footer === undefined ? ["(no output)"] : ["(no output)", footer]);
    },
  );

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
    expect(text).toContain(fields.map(([label, value]) => `${label}: ${value}`).join("\n"));
    for (const [label, value] of fields) {
      expect(theme.fg).toHaveBeenCalledWith("muted", `${label}: `);
      expect(theme.fg).toHaveBeenCalledWith("dim", value);
    }
    expect(text).toContain("(queued...)\nopenai/unique (high)");
  });

  it.each([undefined, ""])("omits the agent field when no agent is named: %j", (agent) => {
    expect(rendered([run(0, { agent })], true)).not.toMatch(/^Agent:/m);
  });

  it("shows none for an empty tool scope and preserves paths outside home", () => {
    expect(rendered([run(0, { tools: [] })], true)).toContain("Cwd: /workspace\nTools: none");
  });

  it.each([
    { model: "openai/unique", thinking: undefined, expected: ["Model: openai/unique"] },
    { model: undefined, thinking: "high", expected: [] },
  ] as const)(
    "shows the model field only when present, model=$model, thinking=$thinking",
    ({ model, thinking, expected }) => {
      const lines = rendered([run(0, { model, thinking })], true).split("\n");
      expect(lines.filter((line) => line.startsWith("Model:"))).toEqual(expected);
    },
  );

  it.each([
    { role: undefined, expected: [] },
    { role: "", expected: [] },
    { role: "Inspect only", expected: ["Role: Inspect only"] },
  ])("shows only populated optional fields: $expected", ({ role, expected }) => {
    const lines = rendered([run(0, { role })], true).split("\n");
    expect(lines.filter((line) => /^Role:/.test(line))).toEqual(expected);
  });

  it.each([1, 2])("hides dispatch fields in collapsed cards with %i run(s)", (count) => {
    const records = Array.from({ length: count }, (_, index) =>
      run(index, { agent: "researcher", role: "Inspect only" }),
    );
    expect(rendered(records, false)).not.toMatch(/^(Task|Agent|Model|Cwd|Tools|Role):/m);
  });

  it.each(["queued", "running"] as const)(
    "expands every run while one is %s and defers totals until completion",
    (status) => {
      const records = [
        run(0, { agent: "researcher" }),
        run(1, { agent: "reviewer", status, items: [], output: "", usage: emptyUsage() }),
      ];
      const text = rendered(records, true);
      expect(text).toContain(`1/2 done, 1 ${status}`);
      expect(text).toContain(`(${status}...)`);
      expect(text.match(/^Task: /gm)).toHaveLength(records.length);
      for (const record of records) {
        expect(text).toContain(rendered([record], true));
        expect(text).toContain(`Agent: ${record.agent}\nModel:`);
      }
      expect(text).toContain("command-0;");
      expect(text).toContain("fourth line");
      expect(text).not.toContain("earlier items");
      expect(text).not.toContain("Total:");

      const collapsed = rendered(records, false);
      expect(collapsed).toContain(`1/2 done, 1 ${status}`);
      expect(collapsed).toContain(`(${status}...)`);
      expect(collapsed).not.toMatch(/^(Task|Agent|Model|Cwd|Tools|Role|Total):/m);
      expect(collapsed).toContain("7 earlier items");
      expect(collapsed).not.toContain("fourth line");

      const completed = rendered([records[0], run(1)], true);
      expect(completed).toContain("2/2 succeeded");
      expect(completed).toContain("Total: 2 turns ↑20 ↓40 R60 W80 $20.0000");
    },
  );

  it.each(["running", "queued", "done"] as const)(
    "omits the redundant background label for %s",
    (status) => {
      for (const expanded of [false, true]) {
        expect(rendered([run(0, { status })], expanded)).not.toMatch(/\bbg\b/);
      }
    },
  );

  it.each([
    { statuses: ["running", "running"], header: "0/2 done, 2 running" },
    { statuses: ["queued", "queued"], header: "0/2 done, 2 queued" },
    { statuses: ["running", "queued"], header: "0/2 done, 1 running, 1 queued" },
    {
      statuses: ["done", "failed", "aborted", "running", "queued"],
      header: "3/5 done, 1 running, 1 queued",
    },
  ] as const)("shows pending multi-run header $header", ({ statuses, header }) => {
    const records = statuses.map((status, index) => run(index, { status }));
    for (const expanded of [false, true]) {
      expect(rendered(records, expanded).split("\n")[0]).toBe(`⏳ subagents ${header}`);
    }
  });

  it.each([false, true])(
    "shows failure details and empty running output, expanded=%s",
    (expanded) => {
      const failed = rendered(
        [
          run(0, { status: "failed", error: "Provider unavailable", items: [], output: "" }),
          run(1, { status: "aborted" }),
        ],
        expanded,
      );
      expect(failed).toContain("0/2 succeeded");
      expect(failed).toContain("[failed]");
      expect(failed).toContain("[aborted]");
      expect(failed).toContain("Provider unavailable");
      expect(failed).toContain("(no output)");
      expect(rendered([run(0, { status: "running", items: [], output: "" })], expanded)).toContain(
        "(running...)",
      );
    },
  );
});

describe("renderResultCard", () => {
  it.each([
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
  ] as const)("uses %s background %s", (statuses, background) => {
    const card = renderResultCard(
      statuses.map((status, index) => run(index, { status })),
      false,
      2,
      theme,
    );
    card.render(mouse.width);
    expect(theme.bg).toHaveBeenCalledWith(background, expect.any(String));
    expect(new Set(vi.mocked(theme.bg).mock.calls.map(([key]) => key))).toEqual(
      new Set([background]),
    );
  });

  it.each([false, true])("toggles on left click from expanded=%s and back again", (expanded) => {
    const card = renderResultCard([run()], expanded, 2, theme);
    const before = card.render(mouse.width);
    expect(before.join("\n").includes("to expand")).toBe(!expanded);
    expect(before.join("\n").includes("Task: task-0")).toBe(expanded);

    expect(region(card).handleMouse(mouse)).toEqual({ handled: true });
    const after = card.render(mouse.width);
    expect(after.join("\n").includes("to expand")).toBe(expanded);
    expect(after.join("\n").includes("Task: task-0")).toBe(!expanded);
    expect(after).not.toEqual(before);

    expect(region(card).handleMouse(mouse)).toEqual({ handled: true });
    expect(card.render(mouse.width)).toEqual(before);
  });

  it.each([false, true])(
    "remembers clicks by array identity until expanded=%s changes",
    (expanded) => {
      const runs = [run(), run(1)];
      const card = renderResultCard(runs, expanded, 2, theme);
      const before = card.render(mouse.width);
      for (const record of runs) {
        expect(before.join("\n").includes(`Task: ${record.task}`)).toBe(expanded);
      }
      expect(region(card).handleMouse(mouse)).toEqual({ handled: true });
      const after = card.render(mouse.width);
      expect(after).not.toEqual(before);
      for (const record of runs) {
        expect(after.join("\n").includes(`Task: ${record.task}`)).toBe(!expanded);
      }

      card.invalidate();
      expect(card.render(mouse.width)).toEqual(after);
      expect(renderResultCard(runs, expanded, 2, theme).render(mouse.width)).toEqual(after);

      expect(renderResultCard(runs, !expanded, 2, theme).render(mouse.width)).toEqual(after);
      expect(renderResultCard(runs, expanded, 2, theme).render(mouse.width)).toEqual(before);
    },
  );

  it.each([false, true])("isolates distinct arrays sharing a run with expanded=%s", (expanded) => {
    const record = run();
    const runs = [record];
    const card = renderResultCard(runs, expanded, 2, theme);
    const before = card.render(mouse.width);
    expect(region(card).handleMouse(mouse)).toEqual({ handled: true });
    const after = card.render(mouse.width);

    const otherRuns = [record];
    const other = renderResultCard(otherRuns, expanded, 2, theme);
    expect(other.render(mouse.width)).toEqual(before);
    expect(region(other).handleMouse(mouse)).toEqual({ handled: true });
    expect(other.render(mouse.width)).toEqual(after);
    expect(region(other).handleMouse(mouse)).toEqual({ handled: true });
    expect(other.render(mouse.width)).toEqual(before);
    expect(renderResultCard(runs, expanded, 2, theme).render(mouse.width)).toEqual(after);

    expect(renderResultCard(otherRuns, !expanded, 2, theme).render(mouse.width)).toEqual(after);
    expect(renderResultCard(otherRuns, expanded, 2, theme).render(mouse.width)).toEqual(before);
    expect(renderResultCard(runs, expanded, 2, theme).render(mouse.width)).toEqual(after);
  });

  it.each([
    ["click", "right"],
    ["move", "left"],
    ["wheel", "left"],
  ] as const)("ignores %s events with the %s button", (type, button) => {
    const card = renderResultCard([run()], false, 2, theme);
    const before = card.render(mouse.width);
    expect(region(card).handleMouse({ ...mouse, type, button })).toBeUndefined();
    expect(card.render(mouse.width)).toEqual(before);
  });

  it.each([0, 2, 4])(
    "uses outputPad=%i as horizontal padding and one blank row above and below",
    (outputPad) => {
      const card = renderResultCard([run()], false, outputPad, theme);
      const lines = card.render(mouse.width).map(stripVTControlCharacters);
      expect(lines[0].trim()).toBe("");
      expect(lines.at(-1)?.trim()).toBe("");
      expect(lines.every((line) => line.startsWith(" ".repeat(outputPad)))).toBe(true);
      expect(lines[1]).toMatch(new RegExp(`^ {${outputPad}}✓ worker-0`));
    },
  );
});
