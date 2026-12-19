import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, it, type Mock, mock } from "node:test";
import { UI_KEY } from "../names.ts";
import type { ActiveRun } from "../run.ts";
import type { SubagentRegistry } from "../runner.ts";
import { StatusDisplay } from "./status.ts";
import { emptyUsage } from "../usage.ts";
import { stub, usage } from "../../fixtures.testing.ts";
import "../../setup.testing.ts";

function active(overrides: Partial<ActiveRun["run"]> = {}): ActiveRun {
  return stub<ActiveRun>({
    run: {
      session: "session-1",
      name: "worker",
      task: "Inspect the code",
      status: "running",
      cwd: "/workspace",
      tools: ["read"],
      items: [],
      output: "",
      usage: emptyUsage(),
      ...overrides,
    },
  });
}

function uiHarness() {
  const fg = mock.fn<Theme["fg"]>((_color, text) => text);
  const theme = stub<Theme>({ fg });
  const setStatus = mock.fn<ExtensionUIContext["setStatus"]>();
  const requestRender = mock.fn<TUI["requestRender"]>();
  const tui = stub<TUI>({ requestRender });
  let widget: Component | undefined;
  const setWidget = mock.fn(
    (_key: string, content: string[] | Parameters<ExtensionUIContext["setWidget"]>[1]) => {
      widget = typeof content === "function" ? content(tui, theme) : undefined;
    },
  );
  return {
    ui: stub<ExtensionUIContext>({ theme, setStatus, setWidget }),
    theme,
    fg,
    setStatus,
    setWidget,
    requestRender,
    render(width = 160): readonly string[] {
      assert(widget, "Expected a background widget");
      return widget.render(width);
    },
  };
}

describe("StatusDisplay", () => {
  let activeRuns: Mock<SubagentRegistry["activeRuns"]>;
  let display: StatusDisplay;
  let h: ReturnType<typeof uiHarness>;

  beforeEach(() => {
    activeRuns = mock.fn<SubagentRegistry["activeRuns"]>(() => []);
    display = new StatusDisplay(stub<SubagentRegistry>({ activeRuns }));
    h = uiHarness();
  });

  it("does nothing without an attached UI", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.refresh();
    display.detach();
    display.detach();
    assert.equal(activeRuns.mock.callCount(), 0);
    assert.equal(h.setStatus.mock.callCount(), 0);
    assert.equal(h.setWidget.mock.callCount(), 0);
  });

  it("draws into the attached UI only when refreshed", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.attach(h.ui);
    assert.equal(activeRuns.mock.callCount(), 0);
    assert.equal(h.setStatus.mock.callCount(), 0);
    assert.equal(h.setWidget.mock.callCount(), 0);

    display.refresh();
    assert.equal(h.setStatus.mock.callCount(), 1);
    assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, "⧉ 1 subagent"]);
    assert.equal(h.setWidget.mock.callCount(), 1);
    assert.deepEqual(
      h.setWidget.mock.calls
        .at(-1)
        ?.arguments?.map((arg, index) => (index === 1 ? typeof arg : arg)),
      [
        UI_KEY,
        "function",
        {
          placement: "belowEditor",
        },
      ],
    );
    assert.deepEqual(h.render(), ["⏳ worker · session-1", "  starting"]);
  });

  for (const { statuses, expected } of [
    { statuses: [], expected: undefined },
    { statuses: ["running"], expected: "⧉ 1 subagent" },
    { statuses: ["running", "running"], expected: "⧉ 2 subagents" },
    { statuses: ["queued"], expected: "⧉ 0 subagents +1 queued" },
    { statuses: ["queued", "queued"], expected: "⧉ 0 subagents +2 queued" },
    { statuses: ["running", "queued", "queued"], expected: "⧉ 1 subagent +2 queued" },
    { statuses: ["running", "running", "queued"], expected: "⧉ 2 subagents +1 queued" },
  ] as const) {
    it(`shows ${expected} for statuses ${statuses}`, () => {
      activeRuns.mock.mockImplementation(() => statuses.map((status) => active({ status })));
      display.attach(h.ui);
      display.refresh();
      assert.equal(h.setStatus.mock.callCount(), 1);
      assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, expected]);
      if (expected !== undefined)
        assert.ok(
          h.fg.mock.calls.some(({ arguments: args }) =>
            isDeepStrictEqual(args, ["accent", expected]),
          ),
        );
      assert.equal(h.setWidget.mock.callCount(), statuses.length ? 1 : 0);
    });
  }

  it("clears the footer when the last active run leaves", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.attach(h.ui);
    display.refresh();
    activeRuns.mock.mockImplementation(() => []);
    display.refresh();
    assert.deepEqual(
      h.setStatus.mock.calls.map((call) => call.arguments),
      [
        [UI_KEY, "⧉ 1 subagent"],
        [UI_KEY, undefined],
      ],
    );
    assert.deepEqual(h.setWidget.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);
  });

  it("creates one widget and requests renders on subsequent refreshes", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.attach(h.ui);
    display.refresh();
    assert.equal(h.requestRender.mock.callCount(), 0);

    display.refresh();
    activeRuns.mock.mockImplementation(() => [
      active(),
      active({ session: "session-2", status: "queued" }),
    ]);
    display.refresh();
    assert.equal(h.setWidget.mock.callCount(), 1);
    assert.deepEqual(
      h.setWidget.mock.calls
        .at(-1)
        ?.arguments?.map((arg, index) => (index === 1 ? typeof arg : arg)),
      [
        UI_KEY,
        "function",
        {
          placement: "belowEditor",
        },
      ],
    );
    assert.equal(h.requestRender.mock.callCount(), 2);
    assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, "⧉ 1 subagent +1 queued"]);
  });

  it("removes the widget once and recreates it when work returns", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.attach(h.ui);
    display.refresh();
    activeRuns.mock.mockImplementation(() => []);
    display.refresh();
    assert.deepEqual(h.setWidget.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);
    assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);

    display.refresh();
    assert.equal(h.setWidget.mock.callCount(), 2);
    assert.equal(h.requestRender.mock.callCount(), 0);

    activeRuns.mock.mockImplementation(() => [active({ status: "queued" })]);
    display.refresh();
    assert.equal(h.setWidget.mock.callCount(), 3);
    assert.deepEqual(
      h.setWidget.mock.calls
        .at(-1)
        ?.arguments?.map((arg, index) => (index === 1 ? typeof arg : arg)),
      [
        UI_KEY,
        "function",
        {
          placement: "belowEditor",
        },
      ],
    );
    assert.deepEqual(h.render(), ["◌ worker · session-1", "  queued"]);
    display.refresh();
    assert.equal(h.requestRender.mock.callCount(), 1);
  });

  it("clears the footer and drawn widget on detach", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.attach(h.ui);
    display.refresh();
    h.setStatus.mock.resetCalls();
    h.setWidget.mock.resetCalls();
    activeRuns.mock.resetCalls();

    display.detach();
    assert.equal(h.setStatus.mock.callCount(), 1);
    assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);
    assert.equal(h.setWidget.mock.callCount(), 1);
    assert.deepEqual(h.setWidget.mock.calls.at(-1)?.arguments, [UI_KEY, undefined]);

    display.refresh();
    display.detach();
    assert.equal(activeRuns.mock.callCount(), 0);
    assert.equal(h.setStatus.mock.callCount(), 1);
    assert.equal(h.setWidget.mock.callCount(), 1);
    assert.equal(h.requestRender.mock.callCount(), 0);
  });

  for (const replacement of [false, true]) {
    it(`forgets the previous widget when attaching a UI, replacement=${replacement}`, () => {
      activeRuns.mock.mockImplementation(() => [active()]);
      display.attach(h.ui);
      display.refresh();
      const next = replacement ? uiHarness() : h;
      h.setStatus.mock.resetCalls();
      h.setWidget.mock.resetCalls();

      display.attach(next.ui);
      assert.equal(next.setStatus.mock.callCount(), 0);
      assert.equal(next.setWidget.mock.callCount(), 0);
      display.refresh();
      assert.equal(next.setStatus.mock.callCount(), 1);
      assert.deepEqual(next.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, "⧉ 1 subagent"]);
      assert.equal(next.setWidget.mock.callCount(), 1);
      assert.deepEqual(
        next.setWidget.mock.calls
          .at(-1)
          ?.arguments?.map((arg, index) => (index === 1 ? typeof arg : arg)),
        [
          UI_KEY,
          "function",
          {
            placement: "belowEditor",
          },
        ],
      );
      assert.equal(next.requestRender.mock.callCount(), 0);
      if (replacement) {
        assert.equal(h.setStatus.mock.callCount(), 0);
        assert.equal(h.setWidget.mock.callCount(), 0);
      }
      display.refresh();
      assert.equal(next.requestRender.mock.callCount(), 1);
      if (replacement) assert.equal(h.requestRender.mock.callCount(), 0);
    });
  }

  it("renders two rows per run in registry order with icons, sessions and optional glance", () => {
    activeRuns.mock.mockImplementation(() => [
      active({ name: "first" }),
      active(),
      active({ status: "queued", name: "waiting" }),
      active({
        session: "session-2",
        name: "reviewer",
        status: "queued",
        model: "openai/unique",
        thinking: "high",
        usage: { ...usage(), turns: 2, contextTokens: 1500 },
      }),
    ]);
    display.attach(h.ui);
    display.refresh();
    assert.equal(h.setStatus.mock.callCount(), 1);
    assert.deepEqual(h.setStatus.mock.calls.at(-1)?.arguments, [UI_KEY, "⧉ 2 subagents +2 queued"]);
    assert.deepEqual(h.render(), [
      "⏳ first · session-1",
      "  starting",
      "⏳ worker · session-1",
      "  starting",
      "◌ waiting · session-1",
      "  queued",
      "◌ reviewer · session-2 · unique (high) · 2 turns · $10.00 · ctx:1.5k",
      "  queued",
    ]);
  });

  it("shows only the latest activity as a formatted tool call or a text preview", () => {
    const current = active({
      output: "Full output is not the latest activity",
      items: [
        { type: "text", text: "Earlier activity" },
        { type: "toolCall", id: "call-1", name: "bash", args: { command: "git status --short" } },
      ],
    });
    activeRuns.mock.mockImplementation(() => [current]);
    display.attach(h.ui);
    display.refresh();
    assert.deepEqual(h.render(), ["⏳ worker · session-1", "  $ git status --short"]);

    current.run.items.push({ type: "text", text: " \tLatest\r\n result   here\n " });
    assert.deepEqual(h.render(), ["⏳ worker · session-1", "  Latest result here"]);
    assert.equal(h.setWidget.mock.callCount(), 1);
  });

  it("reads the current registry when an existing widget renders", () => {
    activeRuns.mock.mockImplementation(() => [active()]);
    display.attach(h.ui);
    display.refresh();
    activeRuns.mock.mockImplementation(() => [
      active(),
      active({ session: "session-2", name: "next", status: "queued" }),
    ]);
    assert.deepEqual(h.render(), [
      "⏳ worker · session-1",
      "  starting",
      "◌ next · session-2",
      "  queued",
    ]);
    activeRuns.mock.mockImplementation(() => []);
    assert.deepEqual(h.render(), []);
    assert.equal(h.setWidget.mock.callCount(), 1);
  });

  it("sanitizes control characters and collapses a run of line breaks in widget fields", () => {
    const dangerous = "\u001b[31m\u202e";
    activeRuns.mock.mockImplementation(() => [
      active({
        name: `name${dangerous}end\r\nnext`,
        task: `task${dangerous}end`,
        items: [
          {
            type: "toolCall",
            id: "call",
            name: "bash",
            args: { command: `echo${dangerous}end\r\nnext` },
          },
        ],
      }),
    ]);
    display.attach(h.ui);
    display.refresh();
    assert.deepEqual(h.render(), ["⏳ nameend next · session-1", "  $ echoend next"]);
  });

  it("flattens every row and truncates headers, tool calls and text to terminal width", () => {
    activeRuns.mock.mockImplementation(() => [
      active({
        name: "工\t作\r\n者",
        session: "session\r\none",
        model: "openai/unique\nmodel",
        items: [
          {
            type: "toolCall",
            id: "call-1",
            name: "bash",
            args: { command: "echo 界\tfirst\r\nsecond" },
          },
        ],
      }),
      active({
        session: "session-2",
        items: [{ type: "text", text: " \tLatest\r\n answer   here\n " }],
      }),
    ]);
    display.attach(h.ui);
    display.refresh();
    assert.deepEqual(h.render(), [
      "⏳ 工 作 者 · session one · unique model",
      "  $ echo 界 first second",
      "⏳ worker · session-2",
      "  Latest answer here",
    ]);

    for (const width of [0, 1, 2, 12, 40, 80]) {
      const lines = h.render(width);
      assert.equal(lines.length, 4);
      for (const line of lines) {
        assert.doesNotMatch(line, /[\t\r\n]/);
        assert.ok(visibleWidth(line) <= width);
        if (width > 0) assert.notEqual(line, "");
      }
    }
    assert.match(h.render(12)[0], /^⏳ 工 作/);
    assert.match(h.render(12)[1], /^ {2}\$ echo /);
  });
});
