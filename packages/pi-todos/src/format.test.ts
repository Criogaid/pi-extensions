import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { makeTask, makeTheme } from "../test/helpers/index.js";
import {
  formatCommandLine,
  formatCountsHeader,
  formatTaskDetails,
  formatThemedLine,
} from "./format.js";

describe("terminal task formatting", () => {
  it.each([
    ["pending", "○"],
    ["in_progress", "◐"],
    ["completed", "✓"],
  ] as const)("renders %s rows with owner and blockers", (status, glyph) => {
    const task = makeTask("3", {
      subject: "Run tests",
      activeForm: "Running tests",
      owner: "agent",
      status,
    });
    expect(formatCommandLine(task, ["1", "2"])).toBe(
      `  ${glyph} #3 Run tests${status === "in_progress" ? " (Running tests)" : ""} @agent › blocked by #1, #2`,
    );
  });

  it("removes terminal controls from user-controlled fields", () => {
    const task = makeTask("1", {
      subject: "Run\u001b[31m tests\nnow",
      activeForm: "Working\rhard",
      owner: "Agent\tA",
      status: "in_progress",
    });
    expect(formatCommandLine(task, [])).toBe("  ◐ #1 Run tests now (Working hard) @Agent A");
    expect(formatThemedLine(task, [], makeTheme() as Theme)).toBe(
      "◐ #1 Run tests now (Working hard) @Agent A",
    );
  });

  it("emphasizes active work, mutes blocked work and strikes completed subjects", () => {
    const theme = makeTheme({
      fg: (color, text) => `<${color}>${text}</${color}>`,
      strikethrough: (text) => `<strike>${text}</strike>`,
    }) as Theme;
    expect(formatThemedLine(makeTask("1", { status: "in_progress" }), [], theme)).toContain(
      "<accent>Task 1</accent>",
    );
    expect(formatThemedLine(makeTask(), ["2"], theme)).toContain("<muted>Task 1</muted>");
    expect(formatThemedLine(makeTask("1", { status: "completed" }), [], theme)).toContain(
      "<strike><muted>Task 1</muted></strike>",
    );
    expect(formatThemedLine(makeTask(), [], theme)).toContain("<text>Task 1</text>");
  });

  it.each([
    ["pending", "○"],
    ["in_progress", "◐"],
    ["completed", "✓"],
  ] as const)("renders minimal %s details without optional fields", (status, glyph) => {
    expect(formatTaskDetails(makeTask("3", { status }), [])).toBe(
      `${glyph} #3 Task 3 [${status}]\n  description: Details 3`,
    );
  });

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
    expect(formatTaskDetails(task, ["2"])).toBe(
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
    expect(
      formatTaskDetails(
        makeTask("1", { status: "completed", activeForm: "Building", metadata: {} }),
        ["2", "3"],
      ),
    ).toBe(
      "✓ #1 Task 1 [completed]\n  description: Details 1\n  activeForm: Building\n  blocked by: #2, #3\n  metadata: {}",
    );
  });
  it("reports counts while omitting zero parts", () => {
    expect(
      formatCountsHeader([
        makeTask(),
        makeTask("2", { status: "in_progress" }),
        makeTask("3", { status: "completed" }),
      ]),
    ).toBe("1/3 completed · 1 in progress · 1 pending");
    expect(formatCountsHeader([makeTask()])).toBe("1 pending");
    expect(formatCountsHeader([makeTask("1", { status: "completed" })])).toBe("1/1 completed");
    expect(formatCountsHeader([])).toBe("");
  });
});
