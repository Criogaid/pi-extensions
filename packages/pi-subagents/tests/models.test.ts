import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelsPrompt, readModelChoices } from "../src/models.js";
import { THINKING_LEVELS } from "../src/names.js";

vi.unmock("@earendil-works/pi-coding-agent");

function writeFixture(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe("model config files", () => {
  let root: string;
  let userFile: string;
  let currentFile: string;
  let cwd: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagent-models-test-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "user"));
    userFile = join(root, "user", "subagent.json");
    currentFile = join(root, "user", "extensions", "pi-subagents", "config.json");
    cwd = join(root, "project", "nested");
    mkdirSync(cwd, { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["invalid JSON", "{", "JSON"],
    ...[null, [], "text", 1, false].map((value) => [
      "top-level value",
      JSON.stringify(value),
      "object",
    ]),
    ...[null, [], "text", 1, false].map((value) => [
      "models value",
      JSON.stringify({ models: value }),
      "models",
    ]),
    ...["", "model", "/model", "provider/", "provider name/model", "provider/model name"].map(
      (ref) => [
        "model key",
        JSON.stringify({ models: { [ref]: { description: "valid" } } }),
        `models["${ref}"]`,
      ],
    ),
    ...[null, [], "text", 1, false].map((entry) => [
      "model entry",
      JSON.stringify({ models: { "p/m": entry } }),
      'models["p/m"]',
    ]),
    ...[undefined, null, [], {}, 1, false, "", " \t "].map((description) => [
      "description",
      JSON.stringify({ models: { "p/m": { description } } }),
      "description",
    ]),
    ...[null, [], {}, 1, false, "", "HIGH", "invalid"].map((thinking) => [
      "thinking",
      JSON.stringify({ models: { "p/m": { description: "valid", thinking } } }),
      "thinking",
    ]),
  ])("rejects invalid %s: %s", (_label, content, field) => {
    writeFixture(userFile, content);
    try {
      readModelChoices(cwd, false);
      expect.unreachable("Expected invalid configuration to throw");
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      expect(error.message).toContain(userFile);
      expect(error.message).toContain(field);
      expect(readFileSync(userFile, "utf8")).toBe(content);
      expect(existsSync(currentFile)).toBe(false);
    }
  });

  it.each(["{}", '{"models":{}}'])("returns no choices from %s", (content) => {
    writeFixture(userFile, content);
    expect(readModelChoices(cwd, false)).toEqual([]);
  });

  it("migrates the user file and uses the new file on subsequent reads and conflicts", () => {
    const config = { models: { "p/m": { description: "User" } } };
    writeFixture(userFile, JSON.stringify(config));
    const expected = [{ ref: "p/m", description: "User", thinking: undefined }];
    expect(readModelChoices(cwd, false)).toEqual(expected);
    expect(existsSync(userFile)).toBe(false);
    expect(JSON.parse(readFileSync(currentFile, "utf8"))).toEqual(config);
    expect(readModelChoices(cwd, false)).toEqual(expected);
    writeFixture(userFile, "{}");
    expect(readModelChoices(cwd, false)).toEqual(expected);
  });

  it("reports invalid current config instead of falling back to a valid legacy file", () => {
    writeFixture(userFile, "{}");
    writeFixture(currentFile, '{"models":false}');
    expect(() => readModelChoices(cwd, false)).toThrow(currentFile);
    expect(existsSync(userFile)).toBe(true);
  });

  it("preserves order and trims descriptions", () => {
    writeFixture(
      userFile,
      JSON.stringify({
        models: {
          "p/one": { description: "  First \n" },
          "p/two/variant": { description: "Second", thinking: "high" },
        },
      }),
    );
    expect(readModelChoices(cwd, false)).toEqual([
      { ref: "p/one", description: "First", thinking: undefined },
      { ref: "p/two/variant", description: "Second", thinking: "high" },
    ]);
  });

  it.each(THINKING_LEVELS)("accepts thinking level %s", (thinking) => {
    writeFixture(
      userFile,
      JSON.stringify({ models: { "p/m": { description: "valid", thinking } } }),
    );
    expect(readModelChoices(cwd, false)).toEqual([{ ref: "p/m", description: "valid", thinking }]);
  });

  it("returns no choices when files are missing", () => {
    expect(readModelChoices(cwd, true)).toEqual([]);
  });

  it("merges the nearest trusted project file, skipping directories, and replaces whole user entries", () => {
    writeFixture(
      userFile,
      JSON.stringify({
        models: {
          "p/shared": { description: "User", thinking: "high" },
          "p/user": { description: "User only" },
        },
      }),
    );
    writeFixture(
      join(root, CONFIG_DIR_NAME, "extensions", "pi-subagents", "config.json"),
      JSON.stringify({ models: { "p/outer": { description: "Outer" } } }),
    );
    writeFixture(
      join(root, "project", CONFIG_DIR_NAME, "subagent.json"),
      JSON.stringify({
        models: {
          "p/shared": { description: "Project" },
          "p/project": { description: "Project only" },
        },
      }),
    );
    mkdirSync(join(cwd, CONFIG_DIR_NAME, "subagent.json"), { recursive: true });
    const expected = [
      { ref: "p/shared", description: "Project", thinking: undefined },
      { ref: "p/user", description: "User only", thinking: undefined },
      { ref: "p/project", description: "Project only", thinking: undefined },
    ];
    const project = join(root, "project", CONFIG_DIR_NAME);
    const legacy = join(project, "subagent.json");
    const current = join(project, "extensions", "pi-subagents", "config.json");
    expect(readModelChoices(cwd, false).map((choice) => choice.description)).toEqual([
      "User",
      "User only",
    ]);
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(current)).toBe(false);
    expect(readModelChoices(cwd, true)).toEqual(expected);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(current)).toBe(true);
    writeFixture(legacy, "{}");
    expect(readModelChoices(cwd, false).map((choice) => choice.description)).toEqual([
      "User",
      "User only",
    ]);
    expect(readModelChoices(join(root, "project"), true)).toEqual(expected);
  });

  it("ignores malformed project config when untrusted but rejects it when trusted", () => {
    writeFixture(userFile, JSON.stringify({ models: { "p/user": { description: "User" } } }));
    const projectFile = join(root, "project", CONFIG_DIR_NAME, "subagent.json");
    writeFixture(projectFile, "{");
    expect(readModelChoices(cwd, false)).toEqual([
      { ref: "p/user", description: "User", thinking: undefined },
    ]);
    expect(() => readModelChoices(cwd, true)).toThrow(projectFile);
  });

  it("propagates malformed user config even when the project is untrusted", () => {
    writeFixture(userFile, "{");
    expect(() => readModelChoices(cwd, false)).toThrow(userFile);
  });
});

describe("modelsPrompt", () => {
  it("emits an instruction and ordered model lines with applicable facts", () => {
    const lines = modelsPrompt(
      [
        { ref: "p/plain", description: "Plain" },
        { ref: "p/thinking", description: "Thinking", thinking: "high" },
        { ref: "p/missing", description: "Missing" },
        { ref: "p/both", description: "Both", thinking: "low" },
      ],
      new Set(["p/plain", "p/thinking"]),
    ).split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBeTruthy();
    expect(lines.slice(1)).toEqual([
      "- p/plain: Plain",
      "- p/thinking (thinking high): Thinking",
      "- p/missing (unavailable now): Missing",
      "- p/both (thinking low, unavailable now): Both",
    ]);
  });

  it("emits only the instruction when no choices exist", () => {
    expect(modelsPrompt([], new Set()).split("\n")).toHaveLength(1);
  });
});
