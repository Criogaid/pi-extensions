import "../../setup.testing.ts";
import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, it } from "node:test";
import { makeTask, makeTheme } from "../../fixtures.testing.ts";
import {
  formatCommandLine,
  formatCountsHeader,
  formatTaskDetails,
  formatThemedLine,
} from "./format.ts";

describe("terminal task formatting", () => {
  for (const [status, glyph] of [
    ["pending", "○"],
    ["in_progress", "◐"],
    ["completed", "✓"],
  ] as const) {
    it(`renders ${status} rows with owner and blockers`, () => {
      const task = makeTask("3", {
        subject: "Run tests",
        activeForm: "Running tests",
        owner: "agent",
        status,
      });
      assert.equal(
        formatCommandLine(task, ["1", "2"]),
        `  ${glyph} #3 Run tests${status === "in_progress" ? " (Running tests)" : ""} @agent › blocked by #1, #2`,
      );
    });
  }

  it("removes terminal controls from user-controlled fields", () => {
    const task = makeTask("1", {
      subject: "Run\u001b[31m tests\nnow",
      activeForm: "Working\rhard",
      owner: "Agent\tA",
      status: "in_progress",
    });
    assert.equal(formatCommandLine(task, []), "  ◐ #1 Run tests now (Working hard) @Agent A");
    assert.equal(
      formatThemedLine(task, [], makeTheme() as Theme),
      "◐ #1 Run tests now (Working hard) @Agent A",
    );
  });

  it("emphasizes active work, mutes blocked work and strikes completed subjects", () => {
    const theme = makeTheme({
      fg: (color, text) => `<${color}>${text}</${color}>`,
      strikethrough: (text) => `<strike>${text}</strike>`,
    }) as Theme;
    assert.ok(
      formatThemedLine(makeTask("1", { status: "in_progress" }), [], theme).includes(
        "<accent>Task 1</accent>",
      ),
    );
    assert.ok(formatThemedLine(makeTask(), ["2"], theme).includes("<muted>Task 1</muted>"));
    assert.ok(
      formatThemedLine(makeTask("1", { status: "completed" }), [], theme).includes(
        "<strike><muted>Task 1</muted></strike>",
      ),
    );
    assert.ok(formatThemedLine(makeTask(), [], theme).includes("<text>Task 1</text>"));
  });

  for (const [status, glyph] of [
    ["pending", "○"],
    ["in_progress", "◐"],
    ["completed", "✓"],
  ] as const) {
    it(`renders minimal ${status} details without optional fields`, () => {
      assert.equal(
        formatTaskDetails(makeTask("3", { status }), []),
        `${glyph} #3 Task 3 [${status}]\n  description: Details 3`,
      );
    });
  }

  it("renders all detail fields and sanitizes terminal text", () => {
    const task = makeTask("3", {
      subject: "Run\u001b[31m tests\nnow",
      description: "Keep\u001b]0;title\u0007 requirements\nintact",
      progress: "Built\u0007\tpart",
      activeForm: "Working\u009b31m\rhard",
      owner: "Agent\u202e\tA",
      status: "in_progress",
      dependsOn: ["1", "2"],
      metadata: { note: "saved", nested: { values: [true, null, 3] }, label: "safe\u202e" },
    });
    assert.equal(
      formatTaskDetails(task, ["2"]),
      [
        "◐ #3 Run tests now [in_progress]",
        "  description: Keep requirements intact",
        "  progress: Built part",
        "  activeForm: Working hard",
        "  owner: Agent A",
        "  dependsOn: #1, #2",
        "  blocked by: #2",
        '  metadata: {"note":"saved","nested":{"values":[true,null,3]},"label":"safe"}',
      ].join("\n"),
    );
  });

  it("shows stored active forms and empty metadata even for completed details", () => {
    assert.equal(
      formatTaskDetails(
        makeTask("1", { status: "completed", activeForm: "Building", metadata: {} }),
        ["2", "3"],
      ),
      "✓ #1 Task 1 [completed]\n  description: Details 1\n  activeForm: Building\n  blocked by: #2, #3\n  metadata: {}",
    );
  });
  it("reports counts while omitting zero parts", () => {
    assert.equal(
      formatCountsHeader([
        makeTask(),
        makeTask("2", { status: "in_progress" }),
        makeTask("3", { status: "completed" }),
      ]),
      "1/3 completed · 1 in progress · 1 pending",
    );
    assert.equal(formatCountsHeader([makeTask()]), "1 pending");
    assert.equal(formatCountsHeader([makeTask("1", { status: "completed" })]), "1/1 completed");
    assert.equal(formatCountsHeader([]), "");
  });
});
