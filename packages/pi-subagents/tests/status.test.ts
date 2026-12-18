import assert from "node:assert/strict";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { UI_KEY } from "../src/names.js";
import type { ActiveRun, SubagentRegistry } from "../src/runner.js";
import { StatusDisplay } from "../src/status.js";
import { emptyUsage } from "../src/usage.js";
import { stub, usage } from "./fixtures.js";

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
  const theme = stub<Theme>({ fg: vi.fn<Theme["fg"]>((_color, text) => text) });
  const setStatus = vi.fn<ExtensionUIContext["setStatus"]>();
  const requestRender = vi.fn<TUI["requestRender"]>();
  const tui = stub<TUI>({ requestRender });
  let widget: Component | undefined;
  const setWidget = vi.fn(
    (_key: string, content: string[] | Parameters<ExtensionUIContext["setWidget"]>[1]) => {
      widget = typeof content === "function" ? content(tui, theme) : undefined;
    },
  );
  return {
    ui: stub<ExtensionUIContext>({ theme, setStatus, setWidget }),
    theme,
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
    activeRuns = vi.fn(() => []);
    display = new StatusDisplay(stub<SubagentRegistry>({ activeRuns }));
    h = uiHarness();
  });

  it("does nothing without an attached UI", () => {
    activeRuns.mockReturnValue([active()]);
    display.refresh();
    display.detach();
    display.detach();
    expect(activeRuns).not.toHaveBeenCalled();
    expect(h.setStatus).not.toHaveBeenCalled();
    expect(h.setWidget).not.toHaveBeenCalled();
  });

  it("draws into the attached UI only when refreshed", () => {
    activeRuns.mockReturnValue([active()]);
    display.attach(h.ui);
    expect(activeRuns).not.toHaveBeenCalled();
    expect(h.setStatus).not.toHaveBeenCalled();
    expect(h.setWidget).not.toHaveBeenCalled();

    display.refresh();
    expect(h.setStatus).toHaveBeenCalledExactlyOnceWith(UI_KEY, "⧉ 1 subagent");
    expect(h.setWidget).toHaveBeenCalledExactlyOnceWith(UI_KEY, expect.any(Function), {
      placement: "belowEditor",
    });
    expect(h.render()).toEqual(["⏳ worker · session-1", "  starting"]);
  });

  it.each([
    { statuses: [], expected: undefined },
    { statuses: ["running"], expected: "⧉ 1 subagent" },
    { statuses: ["running", "running"], expected: "⧉ 2 subagents" },
    { statuses: ["queued"], expected: "⧉ 0 subagents +1 queued" },
    { statuses: ["queued", "queued"], expected: "⧉ 0 subagents +2 queued" },
    { statuses: ["running", "queued", "queued"], expected: "⧉ 1 subagent +2 queued" },
    { statuses: ["running", "running", "queued"], expected: "⧉ 2 subagents +1 queued" },
  ] as const)("shows $expected for statuses $statuses", ({ statuses, expected }) => {
    activeRuns.mockReturnValue(statuses.map((status) => active({ status })));
    display.attach(h.ui);
    display.refresh();
    expect(h.setStatus).toHaveBeenCalledExactlyOnceWith(UI_KEY, expected);
    if (expected !== undefined) expect(h.theme.fg).toHaveBeenCalledWith("accent", expected);
    expect(h.setWidget).toHaveBeenCalledTimes(statuses.length ? 1 : 0);
  });

  it("clears the footer when the last active run leaves", () => {
    activeRuns.mockReturnValue([active()]);
    display.attach(h.ui);
    display.refresh();
    activeRuns.mockReturnValue([]);
    display.refresh();
    expect(h.setStatus.mock.calls).toEqual([
      [UI_KEY, "⧉ 1 subagent"],
      [UI_KEY, undefined],
    ]);
    expect(h.setWidget).toHaveBeenLastCalledWith(UI_KEY, undefined);
  });

  it("creates one widget and requests renders on subsequent refreshes", () => {
    activeRuns.mockReturnValue([active()]);
    display.attach(h.ui);
    display.refresh();
    expect(h.requestRender).not.toHaveBeenCalled();

    display.refresh();
    activeRuns.mockReturnValue([active(), active({ session: "session-2", status: "queued" })]);
    display.refresh();
    expect(h.setWidget).toHaveBeenCalledExactlyOnceWith(UI_KEY, expect.any(Function), {
      placement: "belowEditor",
    });
    expect(h.requestRender).toHaveBeenCalledTimes(2);
    expect(h.setStatus).toHaveBeenLastCalledWith(UI_KEY, "⧉ 1 subagent +1 queued");
  });

  it("removes the widget once and recreates it when work returns", () => {
    activeRuns.mockReturnValue([active()]);
    display.attach(h.ui);
    display.refresh();
    activeRuns.mockReturnValue([]);
    display.refresh();
    expect(h.setWidget).toHaveBeenLastCalledWith(UI_KEY, undefined);
    expect(h.setStatus).toHaveBeenLastCalledWith(UI_KEY, undefined);

    display.refresh();
    expect(h.setWidget).toHaveBeenCalledTimes(2);
    expect(h.requestRender).not.toHaveBeenCalled();

    activeRuns.mockReturnValue([active({ status: "queued" })]);
    display.refresh();
    expect(h.setWidget).toHaveBeenCalledTimes(3);
    expect(h.setWidget).toHaveBeenLastCalledWith(UI_KEY, expect.any(Function), {
      placement: "belowEditor",
    });
    expect(h.render()).toEqual(["◌ worker · session-1", "  queued"]);
    display.refresh();
    expect(h.requestRender).toHaveBeenCalledTimes(1);
  });

  it("clears the footer and drawn widget on detach", () => {
    activeRuns.mockReturnValue([active()]);
    display.attach(h.ui);
    display.refresh();
    h.setStatus.mockClear();
    h.setWidget.mockClear();
    activeRuns.mockClear();

    display.detach();
    expect(h.setStatus).toHaveBeenCalledExactlyOnceWith(UI_KEY, undefined);
    expect(h.setWidget).toHaveBeenCalledExactlyOnceWith(UI_KEY, undefined);

    display.refresh();
    display.detach();
    expect(activeRuns).not.toHaveBeenCalled();
    expect(h.setStatus).toHaveBeenCalledTimes(1);
    expect(h.setWidget).toHaveBeenCalledTimes(1);
    expect(h.requestRender).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "forgets the previous widget when attaching a UI, replacement=%s",
    (replacement) => {
      activeRuns.mockReturnValue([active()]);
      display.attach(h.ui);
      display.refresh();
      const next = replacement ? uiHarness() : h;
      h.setStatus.mockClear();
      h.setWidget.mockClear();

      display.attach(next.ui);
      expect(next.setStatus).not.toHaveBeenCalled();
      expect(next.setWidget).not.toHaveBeenCalled();
      display.refresh();
      expect(next.setStatus).toHaveBeenCalledExactlyOnceWith(UI_KEY, "⧉ 1 subagent");
      expect(next.setWidget).toHaveBeenCalledExactlyOnceWith(UI_KEY, expect.any(Function), {
        placement: "belowEditor",
      });
      expect(next.requestRender).not.toHaveBeenCalled();
      if (replacement) {
        expect(h.setStatus).not.toHaveBeenCalled();
        expect(h.setWidget).not.toHaveBeenCalled();
      }
      display.refresh();
      expect(next.requestRender).toHaveBeenCalledTimes(1);
      if (replacement) expect(h.requestRender).not.toHaveBeenCalled();
    },
  );

  it("renders two rows per run in registry order with icons, sessions and optional glance", () => {
    activeRuns.mockReturnValue([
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
    expect(h.setStatus).toHaveBeenCalledExactlyOnceWith(UI_KEY, "⧉ 2 subagents +2 queued");
    expect(h.render()).toEqual([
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
    activeRuns.mockReturnValue([current]);
    display.attach(h.ui);
    display.refresh();
    expect(h.render()).toEqual(["⏳ worker · session-1", "  $ git status --short"]);

    current.run.items.push({ type: "text", text: " \tLatest\r\n result   here\n " });
    expect(h.render()).toEqual(["⏳ worker · session-1", "  Latest result here"]);
    expect(h.setWidget).toHaveBeenCalledTimes(1);
  });

  it("reads the current registry when an existing widget renders", () => {
    activeRuns.mockReturnValue([active()]);
    display.attach(h.ui);
    display.refresh();
    activeRuns.mockReturnValue([
      active(),
      active({ session: "session-2", name: "next", status: "queued" }),
    ]);
    expect(h.render()).toEqual([
      "⏳ worker · session-1",
      "  starting",
      "◌ next · session-2",
      "  queued",
    ]);
    activeRuns.mockReturnValue([]);
    expect(h.render()).toEqual([]);
    expect(h.setWidget).toHaveBeenCalledTimes(1);
  });

  it("flattens every row and truncates headers, tool calls and text to terminal width", () => {
    activeRuns.mockReturnValue([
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
    expect(h.render()).toEqual([
      "⏳ 工 作 者 · session one · unique model",
      "  $ echo 界 first second",
      "⏳ worker · session-2",
      "  Latest answer here",
    ]);

    for (const width of [0, 1, 2, 12, 40, 80]) {
      const lines = h.render(width);
      expect(lines).toHaveLength(4);
      for (const line of lines) {
        expect(line).not.toMatch(/[\t\r\n]/);
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        if (width > 0) expect(line).not.toBe("");
      }
    }
    expect(h.render(12)[0]).toMatch(/^⏳ 工 作/);
    expect(h.render(12)[1]).toMatch(/^ {2}\$ echo /);
  });
});
