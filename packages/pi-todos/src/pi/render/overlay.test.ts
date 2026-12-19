import "../../setup.testing.ts";
import assert from "node:assert/strict";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  MouseRegion,
  type TUI,
  type TuiMouseEvent,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { describe, it, mock } from "node:test";
import { createMockUI, makeState, makeTask, makeTheme } from "../../fixtures.testing.ts";
import type { Task } from "../schema.ts";
import { TodoOverlay, windowTasks } from "./overlay.ts";
import { setForeground, setTaskState } from "../store.ts";

function numberedTasks(completed = 0, active?: number): Task[] {
  return Array.from({ length: 15 }, (_, index) =>
    makeTask(String(index + 1), {
      status: index + 1 === active ? "in_progress" : index < completed ? "completed" : "pending",
      activeForm: `Working on Task ${index + 1}`,
    }),
  );
}
// The panel reads only these two fields of a host mouse event.
const wheel = (wheelDelta: number) => ({ type: "wheel", wheelDelta }) as TuiMouseEvent;
function setup(tasks: Task[], maxWidgetLines = 12, collapseKey = "alt+o") {
  setForeground("main");
  setTaskState("main", makeState(tasks));
  const theme = makeTheme() as Theme;
  const ui = createMockUI({ theme });
  const requestRender = mock.fn();
  const overlay = new TodoOverlay({ maxWidgetLines, collapseKey });
  // Widget factories only use requestRender on the host TUI in these tests.
  const tui = { requestRender } as unknown as TUI;
  overlay.setUICtx(ui as unknown as ExtensionUIContext);
  overlay.update();
  const call = ui.setWidget.mock.calls.find(
    ({ arguments: [, factory] }) => typeof factory === "function",
  );
  const factory = call?.arguments[1];
  assert.ok(factory, "widget not registered");
  const widget = factory(tui, theme);
  assert.ok(widget instanceof MouseRegion);
  return { overlay, ui, widget, requestRender };
}
function expectWindow(widget: Component, first: number, footer: string) {
  const lines = widget.render(100);
  assert.equal(lines.length, 13);
  assert.deepEqual(
    lines.slice(1, -2).map((line) => line.match(/Task \d+/)?.[0]),
    Array.from({ length: 10 }, (_, index) => `Task ${first + index}`),
  );
  assert.equal(lines.at(-2), `└─ ${footer}`);
  assert.equal(lines.at(-1), "");
}

describe("task windows", () => {
  const tasks = Array.from({ length: 5 }, (_, index) => makeTask(String(index + 1)));
  it("returns all tasks when they fit and counts both hidden sides on overflow", () => {
    assert.deepEqual(windowTasks(tasks.slice(0, 2), 3, 0), {
      visible: tasks.slice(0, 2),
      above: 0,
      below: 0,
    });
    assert.deepEqual(windowTasks(tasks, 2, 1), { visible: tasks.slice(1, 3), above: 1, below: 2 });
    assert.deepEqual(windowTasks([], 2, 0), { visible: [], above: 0, below: 0 });
  });
  it("clamps negative and excessive offsets and truncates fractional offsets", () => {
    assert.deepEqual(windowTasks(tasks, 2, 99), { visible: tasks.slice(3), above: 3, below: 0 });
    assert.deepEqual(windowTasks(tasks, 2, -4), { visible: tasks.slice(0, 2), above: 0, below: 3 });
    assert.deepEqual(windowTasks(tasks, 2, 1.9), {
      visible: tasks.slice(1, 3),
      above: 1,
      below: 2,
    });
  });
});

describe("task overlay", () => {
  it("shows task ids and counts visible tasks outside the current window", () => {
    const { widget, ui } = setup(
      [
        makeTask("1", { status: "completed" }),
        makeTask("2"),
        makeTask("3"),
        makeTask("4"),
        makeTask("5"),
      ],
      4,
    );
    const registration = ui.setWidget.mock.calls.find(
      ({ arguments: [key, factory] }) => key === "pi-todos" && typeof factory === "function",
    );
    assert.deepEqual(registration?.arguments[2], { placement: "aboveEditor" });
    assert.deepEqual(widget.render(100), [
      "● Tasks (1/5)",
      "├─ ○ #2 Task 2",
      "├─ ○ #3 Task 3",
      "└─ ↑ 1 above · ↓ 2 below",
      "",
    ]);
  });

  for (const { active, completed, first, footer } of [
    { active: 11, completed: 10, first: 6, footer: "↑ 5 above" },
    { active: 1, completed: 0, first: 1, footer: "↓ 5 below" },
    { active: 15, completed: 14, first: 6, footer: "↑ 5 above" },
  ]) {
    it(`keeps active task ${active} visible`, () => {
      const { widget } = setup(numberedTasks(completed, active));
      expectWindow(widget, first, footer);
      assert.equal(widget.render(100)[0], `● Tasks (${completed}/15)`);
      assert.ok(
        widget.render(100).includes(`├─ ◐ #${active} Task ${active} (Working on Task ${active})`),
      );
    });
  }

  it("focuses the first in-progress task rather than earlier pending or later active tasks", () => {
    const tasks = numberedTasks(0, 4).map((task) =>
      task.id === "12" ? { ...task, status: "in_progress" as const } : task,
    );
    const { widget } = setup(tasks);
    expectWindow(widget, 4, "↑ 3 above · ↓ 2 below");
  });

  for (const { completed, first, footer } of [{ completed: 13, first: 6, footer: "↑ 5 above" }]) {
    it(`focuses unfinished work or the top when ${completed} tasks are completed`, () => {
      expectWindow(setup(numberedTasks(completed)).widget, first, footer);
    });
  }

  it("shows every task and displays only open blockers", () => {
    const { widget } = setup([
      makeTask("1", { metadata: { _internal: true }, status: "in_progress" }),
      makeTask("2", { status: "completed" }),
      makeTask("3"),
      makeTask("4", { owner: "agent", dependsOn: ["2", "3"] }),
    ]);
    const lines = widget.render(100);
    assert.equal(lines[0], "● Tasks (1/4)");
    assert.ok(lines.join("\n").includes("#1"));
    assert.ok(lines.join("\n").includes("#4 Task 4 @agent › blocked by #3"));
    assert.ok(!lines.join("\n").includes("blocked by #2"));
  });

  it("hides completed-only panels without deleting their state", () => {
    const { overlay, ui } = setup([makeTask("1")]);
    setTaskState("main", makeState([makeTask("1", { status: "completed" })]));
    overlay.update();
    assert.equal(overlay.isRegistered(), false);
    assert.deepEqual(ui.setWidget.mock.calls.at(-1)?.arguments, ["pi-todos", undefined]);
  });

  it("unregisters an empty list and stays disposed", () => {
    const { overlay, ui } = setup([makeTask()]);
    setTaskState("main", makeState([]));
    overlay.update();
    assert.equal(overlay.isRegistered(), false);
    assert.deepEqual(ui.setWidget.mock.calls.at(-1)?.arguments, ["pi-todos", undefined]);
    setTaskState("main", makeState([makeTask()]));
    overlay.update();
    overlay.dispose();
    overlay.update();
    assert.equal(overlay.isRegistered(), false);
  });

  it("collapses with the bound shortcut hint and requests a full redraw", () => {
    const { overlay, widget, requestRender } = setup([makeTask("1")], 12, "ctrl+]");
    overlay.toggleCollapse();
    assert.deepEqual(widget.render(100), ["● Tasks (0/1)", "└─ ctrl+] to expand", ""]);
    assert.ok(
      requestRender.mock.calls.some(
        (call) => call.arguments.length === 1 && call.arguments[0] === true,
      ),
    );
    overlay.toggleCollapse();
    assert.ok(widget.render(100).includes("└─ ○ #1 Task 1"));
  });

  it("shows every task while expanded and restores the clamped focused window", () => {
    const { widget, ui } = setup(numberedTasks(14, 15));
    expectWindow(widget, 6, "↑ 5 above");
    const getToolsExpanded = mock.fn(() => true);
    Object.assign(ui, { getToolsExpanded });
    const lines = widget.render(100);
    assert.equal(lines.length, 17);
    assert.deepEqual(
      lines.slice(1, -1).map((line) => line.match(/Task \d+/)?.[0]),
      Array.from({ length: 15 }, (_, i) => `Task ${i + 1}`),
    );
    assert.equal(
      lines.some((line) => /[↑↓]/.test(line)),
      false,
    );
    assert.equal(widget.handleMouse(wheel(-1)), undefined);
    for (const line of widget.render(12)) assert.ok(visibleWidth(line) <= 12);
    getToolsExpanded.mock.mockImplementation(() => false);
    expectWindow(widget, 6, "↑ 5 above");
  });

  it("scrolls between windows, clamps at both edges and leaves edge events unhandled", () => {
    const { widget } = setup(numberedTasks());
    assert.equal(widget.handleMouse(wheel(-1)), undefined);
    assert.deepEqual(widget.handleMouse(wheel(2)), { handled: true });
    expectWindow(widget, 3, "↑ 2 above · ↓ 3 below");
    assert.deepEqual(widget.handleMouse(wheel(99)), { handled: true });
    expectWindow(widget, 6, "↑ 5 above");
    assert.equal(widget.handleMouse(wheel(1)), undefined);
    assert.deepEqual(widget.handleMouse(wheel(-1)), { handled: true });
    expectWindow(widget, 5, "↑ 4 above · ↓ 1 below");
    assert.equal(widget.handleMouse({ type: "click" } as TuiMouseEvent), undefined);
    assert.equal(widget.handleMouse(wheel(0)), undefined);
  });

  it("moves up from a focus offset beyond the last full window", () => {
    const { widget } = setup(numberedTasks(14, 15));
    assert.deepEqual(widget.handleMouse(wheel(-1)), { handled: true });
    expectWindow(widget, 5, "↑ 4 above · ↓ 1 below");
  });

  it("preserves the window on identical state and refocuses when the task list changes", () => {
    const tasks = numberedTasks(10, 11);
    const { overlay, widget } = setup(tasks);
    widget.handleMouse(wheel(-3));
    expectWindow(widget, 3, "↑ 2 above · ↓ 3 below");
    setTaskState("main", makeState(structuredClone(tasks)));
    overlay.update();
    expectWindow(widget, 3, "↑ 2 above · ↓ 3 below");
    setTaskState(
      "main",
      makeState(tasks.map((task) => (task.id === "1" ? { ...task, description: "Edited" } : task))),
    );
    overlay.update();
    expectWindow(widget, 6, "↑ 5 above");
    setTaskState("main", makeState(numberedTasks(0, 1)));
    overlay.update();
    expectWindow(widget, 1, "↓ 5 below");
  });

  it("leaves the wheel unhandled when the list fits or is collapsed", () => {
    assert.equal(setup([makeTask()]).widget.handleMouse(wheel(2)), undefined);
    const { overlay, widget } = setup(numberedTasks());
    overlay.toggleCollapse();
    assert.equal(widget.handleMouse(wheel(2)), undefined);
    overlay.toggleCollapse();
    expectWindow(widget, 1, "↓ 5 below");
  });

  it("registers a replacement UI and follows its current theme", () => {
    const { overlay } = setup([makeTask()]);
    const themed = makeTheme({ fg: (color, text) => `<${color}>${text}</${color}>` }) as Theme;
    const ui = createMockUI({ theme: themed });
    overlay.setUICtx(ui as unknown as ExtensionUIContext);
    overlay.update();
    const factory = ui.setWidget.mock.calls[0].arguments[1];
    assert.ok(factory);
    const widget = factory({ requestRender: mock.fn() } as unknown as TUI, themeFallback());
    assert.ok(widget.render(200)[0].includes("<accent>Tasks (0/1)</accent>"));
    Object.assign(ui, { theme: makeTheme() as Theme });
    assert.equal(widget.render(200)[0], "● Tasks (0/1)");
  });
});

function themeFallback(): Theme {
  return makeTheme() as Theme;
}

describe("overlay boundary behavior", () => {
  it("hides all-completed state and shows unfinished state", () => {
    const { overlay, ui, widget } = setup([makeTask("1"), makeTask("2", { status: "completed" })]);
    assert.equal(widget.render(100)[0], "● Tasks (1/2)");
    setTaskState(
      "main",
      makeState([makeTask("1", { status: "completed" }), makeTask("2", { status: "completed" })]),
    );
    assert.deepEqual(widget.render(100), []);
    overlay.update();
    assert.deepEqual(ui.setWidget.mock.calls.at(-1)?.arguments, ["pi-todos", undefined]);
    assert.equal(overlay.isRegistered(), false);
  });

  it("disposes safely without a UI or an existing widget registration", () => {
    const overlay = new TodoOverlay({ maxWidgetLines: 12, collapseKey: "alt+o" });
    assert.doesNotThrow(() => overlay.dispose());
    const ui = createMockUI();
    overlay.setUICtx(ui as unknown as ExtensionUIContext);
    overlay.dispose();
    assert.equal(ui.setWidget.mock.callCount(), 0);
  });

  it("unregisters a registered widget exactly once on disposal", () => {
    const { overlay, ui } = setup([makeTask()]);
    ui.setWidget.mock.resetCalls();
    overlay.dispose();
    assert.deepEqual(
      ui.setWidget.mock.calls.map((call) => call.arguments),
      [["pi-todos", undefined]],
    );
    assert.equal(overlay.isRegistered(), false);
    overlay.dispose();
    assert.equal(ui.setWidget.mock.callCount(), 1);
  });

  it("shows every task without a footer when the list exactly fills the row budget", () => {
    const { widget } = setup([makeTask("1"), makeTask("2"), makeTask("3")], 4);
    assert.deepEqual(widget.render(100), [
      "● Tasks (0/3)",
      "├─ ○ #1 Task 1",
      "├─ ○ #2 Task 2",
      "└─ ○ #3 Task 3",
      "",
    ]);
    assert.equal(widget.handleMouse(wheel(1)), undefined);
    assert.equal(widget.handleMouse(wheel(-1)), undefined);
  });
});
