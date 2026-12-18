import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { setKeybindings, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { before, describe, it, mock } from "node:test";
// These UI modules are not package exports, so exercise the installed Pi 1.3.0 files directly.
import { KeybindingsManager } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { CustomMessageComponent } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-message.js";
import {
  initTheme,
  Theme,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { RESULT_MESSAGE_TYPE } from "../pi/names.ts";
import { renderResultCard } from "../pi/render/cards.ts";
import type { RunRecord } from "../pi/runner.ts";
import { emptyUsage } from "../pi/usage.ts";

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
    (message, context, theme) => {
      assert.equal(message.details, details);
      return renderResultCard(
        message.details.runs,
        context.expanded,
        context.outputPad,
        theme,
        context,
      );
    },
  );
}

function rendered(component: CustomMessageComponent): string[] {
  return component.render(width).map(stripVTControlCharacters);
}

function expectExpansion(component: CustomMessageComponent, expanded: boolean, count = 1): void {
  const lines = rendered(component);
  if (count === 1) assert.equal(lines.length, expanded ? 19 : 27);
  const text = lines.join("\n");
  const hint = `(${expandKey} to expand)`;
  if (expanded) assert.ok(!text.includes(hint));
  else assert.ok(text.includes(hint));
  for (const field of ["Model: openai/unique (high)", "Cwd: /workspace", "Tools: read, bash"]) {
    assert.equal(text.includes(field), expanded);
  }
  for (let index = 0; index < count; index++) {
    assert.ok(text.includes(`worker-${index}`));
    assert.equal(text.includes(`Final answer ${index}`), expanded);
    assert.equal(text.includes(`Task: Inspect result card ${index}`), expanded);
  }
}

describe("result card in the real CustomMessageComponent", () => {
  before(
    () => {
      initTheme("dark", false);
      setKeybindings(new KeybindingsManager({ "app.tools.expand": expandKey }));
    },
    { timeout: 30000 },
  );

  for (const input of ["keyboard", "mouse"] as const)
    it(`expands a saved result without dispatch scope via ${input}`, { timeout: 30000 }, () => {
      const { cwd: _cwd, tools: _tools, ...legacy } = run();
      const component = messageCard([legacy]);
      rendered(component);
      if (input === "keyboard") component.setExpanded(true);
      else assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
      const text = rendered(component).join("\n");
      assert.ok(text.includes(`Task: ${legacy.task}`));
      assert.ok(text.includes("Model: openai/unique (high)"));
      assert.ok(text.includes("Final answer 0"));
      for (const field of ["Cwd:", "Tools:", "Role:"]) assert.ok(!text.includes(field));
    });

  for (const [statuses, background] of [
    [["done", "done"], "toolSuccessBg"],
    [["done", "failed"], "toolErrorBg"],
    [["aborted", "done"], "toolErrorBg"],
    [["failed", "aborted"], "toolErrorBg"],
    [["done", "queued"], "toolPendingBg"],
    [["running", "done"], "toolPendingBg"],
    [["failed", "running"], "toolPendingBg"],
    [["queued", "aborted"], "toolPendingBg"],
  ] as const)
    it(`renders ${statuses} with the real ${background} background`, { timeout: 30000 }, () => {
      const runs = statuses.map((status, index) => run(index, { status }));
      const component = messageCard(runs);
      // The exported theme is a forwarding proxy; spy on its real method implementation.
      const bg = mock.method(Theme.prototype, "bg");
      try {
        const lines = component.render(width);
        assert.ok(
          bg.mock.calls.some(
            ({ arguments: [key, value] }) => key === background && typeof value === "string",
          ),
        );
        assert.deepEqual(
          new Set(bg.mock.calls.map(({ arguments: [key] }) => key)),
          new Set([background]),
        );
        for (const record of runs)
          assert.ok(lines.map(stripVTControlCharacters).join("\n").includes(record.name));
      } finally {
        bg.mock.restore();
      }
    });

  for (const count of [1, 2])
    describe(`with ${count} run(s)`, () => {
      it("routes consecutive left clicks to expand and collapse the card", {
        timeout: 30000,
      }, () => {
        const component = messageCard(Array.from({ length: count }, (_, index) => run(index)));
        expectExpansion(component, false, count);
        assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
        expectExpansion(component, true, count);
        assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
        expectExpansion(component, false, count);
      });

      for (const expanded of [false, true])
        it(`follows global expansion after a click from expanded=${expanded}`, {
          timeout: 30000,
        }, () => {
          const component = messageCard(Array.from({ length: count }, (_, index) => run(index)));
          component.setExpanded(expanded);
          expectExpansion(component, expanded, count);
          assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
          expectExpansion(component, !expanded, count);

          component.setExpanded(!expanded);
          expectExpansion(component, !expanded, count);
          component.setExpanded(expanded);
          expectExpansion(component, expanded, count);
        });

      for (const expanded of [false, true])
        it(`keeps a click through invalidation until global expansion flips from ${expanded}`, {
          timeout: 30000,
        }, () => {
          const runs = Array.from({ length: count }, (_, index) => run(index));
          const component = messageCard(runs);
          component.setExpanded(expanded);
          expectExpansion(component, expanded, count);
          assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
          expectExpansion(component, !expanded, count);

          component.invalidate();
          expectExpansion(component, !expanded, count);
          component.setExpanded(!expanded);
          component.invalidate();
          expectExpansion(component, !expanded, count);
          component.setExpanded(expanded);
          component.invalidate();
          expectExpansion(component, expanded, count);
        });
    });

  for (const status of ["queued", "running"] as const)
    it(`expands both runs while one is ${status}`, { timeout: 30000 }, () => {
      const component = messageCard([run(), run(1, { status, items: [], output: "" })]);
      component.setExpanded(true);
      const text = rendered(component).join("\n");
      for (let index = 0; index < 2; index++) {
        assert.ok(text.includes(`Task: Inspect result card ${index}`));
      }
      assert.ok(text.includes("Model: openai/unique (high)"));
      assert.ok(text.includes("Cwd: /workspace"));
      assert.ok(text.includes("Tools: read, bash"));
      assert.ok(text.includes("Final answer 0"));
      assert.ok(text.includes(`(${status}...)`));
      assert.ok(!text.includes("Total:"));
    });

  it("preserves a click when a new component renders the same array", { timeout: 30000 }, () => {
    const runs = [run(), run(1)];
    const component = messageCard(runs);
    expectExpansion(component, false, runs.length);
    assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
    expectExpansion(component, true, runs.length);

    const rebuilt = messageCard(runs);
    expectExpansion(rebuilt, true, runs.length);
    rebuilt.invalidate();
    expectExpansion(rebuilt, true, runs.length);
    assert.partialDeepStrictEqual(rebuilt.handleMouse(click), { handled: true });
    expectExpansion(rebuilt, false, runs.length);
    component.invalidate();
    expectExpansion(component, false, runs.length);
  });

  for (const expanded of [false, true])
    it(`isolates messages with distinct arrays sharing a run, expanded=${expanded}`, {
      timeout: 30000,
    }, () => {
      const record = run();
      const component = messageCard([record]);
      component.setExpanded(expanded);
      expectExpansion(component, expanded);
      assert.partialDeepStrictEqual(component.handleMouse(click), { handled: true });
      expectExpansion(component, !expanded);

      const other = messageCard([record]);
      other.setExpanded(expanded);
      expectExpansion(other, expanded);
      component.invalidate();
      expectExpansion(component, !expanded);
      assert.partialDeepStrictEqual(other.handleMouse(click), { handled: true });
      expectExpansion(other, !expanded);
      assert.partialDeepStrictEqual(other.handleMouse(click), { handled: true });
      expectExpansion(other, expanded);
      component.invalidate();
      expectExpansion(component, !expanded);

      other.setExpanded(!expanded);
      other.setExpanded(expanded);
      other.invalidate();
      expectExpansion(other, expanded);
      component.invalidate();
      expectExpansion(component, !expanded);
    });
});
