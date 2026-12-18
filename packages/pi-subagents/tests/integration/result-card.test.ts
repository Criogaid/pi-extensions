import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { setKeybindings, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
// These UI modules are not package exports, so exercise the installed Pi 1.3.0 files directly.
import { KeybindingsManager } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { CustomMessageComponent } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-message.js";
import {
  initTheme,
  Theme,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { RESULT_MESSAGE_TYPE } from "../../src/names.js";
import { renderResultCard } from "../../src/render.js";
import type { RunRecord } from "../../src/runner.js";
import { emptyUsage } from "../../src/usage.js";

const width = 50;
const expandKey = "ctrl+shift+e";
const click: TuiMouseEvent = {
  type: "click",
  button: "left",
  x: 5,
  y: 4,
  screenX: 5,
  screenY: 4,
  width,
  height: 40,
  shift: false,
  alt: false,
  ctrl: false,
};

function run(index = 0, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    session: `card-session-${index}`,
    name: `worker-${index}`,
    task: `Inspect result card ${index}`,
    status: "done",
    model: "openai/unique",
    thinking: "high",
    cwd: "/workspace",
    tools: ["read", "bash"],
    items: Array.from({ length: 14 }, (_, index) => ({
      type: "text",
      text: `progress-${index}\nnext line`,
    })),
    output: [
      `Final answer ${index}`,
      "",
      ...Array.from({ length: 7 }, (_, item) => `- Finding ${item + 1}`),
    ].join("\n"),
    usage: emptyUsage(),
    ...overrides,
  };
}

function messageCard(runs: RunRecord[]): CustomMessageComponent {
  const details = { runs };
  return new CustomMessageComponent(
    {
      role: "custom",
      customType: RESULT_MESSAGE_TYPE,
      content: runs.map((record) => record.output).join("\n\n"),
      display: true,
      details,
      timestamp: 0,
    },
    (message, { expanded, outputPad }, theme) => {
      assert.equal(message.details, details);
      return renderResultCard(message.details.runs, expanded, outputPad, theme);
    },
  );
}

function rendered(component: CustomMessageComponent): string[] {
  return component.render(width).map(stripVTControlCharacters);
}

function expectExpansion(component: CustomMessageComponent, expanded: boolean, count = 1): void {
  const lines = rendered(component);
  if (count === 1) expect(lines).toHaveLength(expanded ? 19 : 27);
  const text = lines.join("\n");
  const hint = `(${expandKey} to expand)`;
  if (expanded) expect(text).not.toContain(hint);
  else expect(text).toContain(hint);
  for (const field of ["Model: openai/unique (high)", "Cwd: /workspace", "Tools: read, bash"]) {
    expect(text.includes(field)).toBe(expanded);
  }
  for (let index = 0; index < count; index++) {
    expect(text).toContain(`worker-${index}`);
    expect(text.includes(`Final answer ${index}`)).toBe(expanded);
    expect(text.includes(`Task: Inspect result card ${index}`)).toBe(expanded);
  }
}

describe("result card in the real CustomMessageComponent", () => {
  beforeAll(() => {
    initTheme("dark", false);
    setKeybindings(new KeybindingsManager({ "app.tools.expand": expandKey }));
  });

  it.each(["keyboard", "mouse"] as const)(
    "expands a saved result without dispatch scope via %s",
    (input) => {
      const { cwd: _cwd, tools: _tools, ...legacy } = run();
      const component = messageCard([legacy]);
      rendered(component);
      if (input === "keyboard") component.setExpanded(true);
      else expect(component.handleMouse(click)).toMatchObject({ handled: true });
      const text = rendered(component).join("\n");
      expect(text).toContain(`Task: ${legacy.task}`);
      expect(text).toContain("Model: openai/unique (high)");
      expect(text).toContain("Final answer 0");
      for (const field of ["Cwd:", "Tools:", "Role:"]) expect(text).not.toContain(field);
    },
  );

  it.each([
    [["done", "done"], "toolSuccessBg"],
    [["done", "failed"], "toolErrorBg"],
    [["aborted", "done"], "toolErrorBg"],
    [["failed", "aborted"], "toolErrorBg"],
    [["done", "queued"], "toolPendingBg"],
    [["running", "done"], "toolPendingBg"],
    [["failed", "running"], "toolPendingBg"],
    [["queued", "aborted"], "toolPendingBg"],
  ] as const)("renders %s with the real %s background", (statuses, background) => {
    const runs = statuses.map((status, index) => run(index, { status }));
    const component = messageCard(runs);
    // The exported theme is a forwarding proxy; spy on its real method implementation.
    const bg = vi.spyOn(Theme.prototype, "bg");
    try {
      const lines = component.render(width);
      expect(bg).toHaveBeenCalledWith(background, expect.any(String));
      expect(new Set(bg.mock.calls.map(([key]) => key))).toEqual(new Set([background]));
      for (const record of runs)
        expect(lines.map(stripVTControlCharacters).join("\n")).toContain(record.name);
    } finally {
      bg.mockRestore();
    }
  });

  describe.each([1, 2])("with %i run(s)", (count) => {
    it("routes consecutive left clicks to expand and collapse the card", () => {
      const component = messageCard(Array.from({ length: count }, (_, index) => run(index)));
      expectExpansion(component, false, count);
      expect(component.handleMouse(click)).toMatchObject({ handled: true });
      expectExpansion(component, true, count);
      expect(component.handleMouse(click)).toMatchObject({ handled: true });
      expectExpansion(component, false, count);
    });

    it.each([false, true])(
      "follows global expansion after a click from expanded=%s",
      (expanded) => {
        const component = messageCard(Array.from({ length: count }, (_, index) => run(index)));
        component.setExpanded(expanded);
        expectExpansion(component, expanded, count);
        expect(component.handleMouse(click)).toMatchObject({ handled: true });
        expectExpansion(component, !expanded, count);

        component.setExpanded(!expanded);
        expectExpansion(component, !expanded, count);
        component.setExpanded(expanded);
        expectExpansion(component, expanded, count);
      },
    );

    it.each([false, true])(
      "keeps a click through invalidation until global expansion flips from %s",
      (expanded) => {
        const runs = Array.from({ length: count }, (_, index) => run(index));
        const component = messageCard(runs);
        component.setExpanded(expanded);
        expectExpansion(component, expanded, count);
        expect(component.handleMouse(click)).toMatchObject({ handled: true });
        expectExpansion(component, !expanded, count);

        component.invalidate();
        expectExpansion(component, !expanded, count);
        component.setExpanded(!expanded);
        component.invalidate();
        expectExpansion(component, !expanded, count);
        component.setExpanded(expanded);
        component.invalidate();
        expectExpansion(component, expanded, count);
      },
    );
  });

  it.each(["queued", "running"] as const)("expands both runs while one is %s", (status) => {
    const component = messageCard([run(), run(1, { status, items: [], output: "" })]);
    component.setExpanded(true);
    const text = rendered(component).join("\n");
    for (let index = 0; index < 2; index++) {
      expect(text).toContain(`Task: Inspect result card ${index}`);
    }
    expect(text).toContain("Model: openai/unique (high)");
    expect(text).toContain("Cwd: /workspace");
    expect(text).toContain("Tools: read, bash");
    expect(text).toContain("Final answer 0");
    expect(text).toContain(`(${status}...)`);
    expect(text).not.toContain("Total:");
  });

  it("preserves a click when a new component renders the same array", () => {
    const runs = [run(), run(1)];
    const component = messageCard(runs);
    expectExpansion(component, false, runs.length);
    expect(component.handleMouse(click)).toMatchObject({ handled: true });
    expectExpansion(component, true, runs.length);

    const rebuilt = messageCard(runs);
    expectExpansion(rebuilt, true, runs.length);
    rebuilt.invalidate();
    expectExpansion(rebuilt, true, runs.length);
    expect(rebuilt.handleMouse(click)).toMatchObject({ handled: true });
    expectExpansion(rebuilt, false, runs.length);
    component.invalidate();
    expectExpansion(component, false, runs.length);
  });

  it.each([false, true])(
    "isolates messages with distinct arrays sharing a run, expanded=%s",
    (expanded) => {
      const record = run();
      const component = messageCard([record]);
      component.setExpanded(expanded);
      expectExpansion(component, expanded);
      expect(component.handleMouse(click)).toMatchObject({ handled: true });
      expectExpansion(component, !expanded);

      const other = messageCard([record]);
      other.setExpanded(expanded);
      expectExpansion(other, expanded);
      component.invalidate();
      expectExpansion(component, !expanded);
      expect(other.handleMouse(click)).toMatchObject({ handled: true });
      expectExpansion(other, !expanded);
      expect(other.handleMouse(click)).toMatchObject({ handled: true });
      expectExpansion(other, expanded);
      component.invalidate();
      expectExpansion(component, !expanded);

      other.setExpanded(!expanded);
      other.setExpanded(expanded);
      other.invalidate();
      expectExpansion(other, expanded);
      component.invalidate();
      expectExpansion(component, !expanded);
    },
  );
});
