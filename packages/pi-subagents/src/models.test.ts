import { modelsPrompt, readModelChoices } from "./models.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, it } from "node:test";
import { THINKING_LEVELS } from "./names.ts";

function writeFixture(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const previousDir = process.env.PI_CODING_AGENT_DIR;
describe("model config files", () => {
  let root: string;
  let userFile: string;
  let currentFile: string;
  let cwd: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagent-models-test-"));
    process.env.PI_CODING_AGENT_DIR = join(root, "user");
    userFile = join(root, "user", "subagent.json");
    currentFile = join(root, "user", "extensions", "pi-subagents", "config.json");
    cwd = join(root, "project", "nested");
    mkdirSync(cwd, { recursive: true });
  });
  afterEach(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  });

  for (const [_label, content, field] of [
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
  ] as const) {
    it(`rejects invalid ${_label}: ${content}`, () => {
      writeFixture(userFile, content);
      try {
        readModelChoices(cwd, false);
        assert.fail("Expected invalid configuration to throw");
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        assert.ok(error.message.includes(userFile));
        assert.ok(error.message.includes(field));
        assert.equal(readFileSync(userFile, "utf8"), content);
        assert.equal(existsSync(currentFile), false);
      }
    });
  }

  for (const content of ["{}", '{"models":{}}']) {
    it(`returns no choices from ${content}`, () => {
      writeFixture(userFile, content);
      assert.deepEqual(readModelChoices(cwd, false), []);
    });
  }

  it("migrates the user file and uses the new file on subsequent reads and conflicts", () => {
    const config = { models: { "p/m": { description: "User" } } };
    writeFixture(userFile, JSON.stringify(config));
    const expected = [{ ref: "p/m", description: "User", thinking: undefined }];
    assert.deepEqual(readModelChoices(cwd, false), expected);
    assert.equal(existsSync(userFile), false);
    assert.deepEqual(JSON.parse(readFileSync(currentFile, "utf8")), config);
    assert.deepEqual(readModelChoices(cwd, false), expected);
    writeFixture(userFile, "{}");
    assert.deepEqual(readModelChoices(cwd, false), expected);
  });

  it("reports invalid current config instead of falling back to a valid legacy file", () => {
    writeFixture(userFile, "{}");
    writeFixture(currentFile, '{"models":false}');
    assert.throws(
      () => readModelChoices(cwd, false),
      (error: unknown) => error instanceof Error && error.message.includes(currentFile),
    );
    assert.equal(existsSync(userFile), true);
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
    assert.deepEqual(readModelChoices(cwd, false), [
      { ref: "p/one", description: "First", thinking: undefined },
      { ref: "p/two/variant", description: "Second", thinking: "high" },
    ]);
  });

  for (const thinking of THINKING_LEVELS) {
    it(`accepts thinking level ${thinking}`, () => {
      writeFixture(
        userFile,
        JSON.stringify({ models: { "p/m": { description: "valid", thinking } } }),
      );
      assert.deepEqual(readModelChoices(cwd, false), [
        { ref: "p/m", description: "valid", thinking },
      ]);
    });
  }

  it("returns no choices when files are missing", () => {
    assert.deepEqual(readModelChoices(cwd, true), []);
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
    assert.deepEqual(
      readModelChoices(cwd, false).map((choice) => choice.description),
      ["User", "User only"],
    );
    assert.equal(existsSync(legacy), true);
    assert.equal(existsSync(current), false);
    assert.deepEqual(readModelChoices(cwd, true), expected);
    assert.equal(existsSync(legacy), false);
    assert.equal(existsSync(current), true);
    writeFixture(legacy, "{}");
    assert.deepEqual(
      readModelChoices(cwd, false).map((choice) => choice.description),
      ["User", "User only"],
    );
    assert.deepEqual(readModelChoices(join(root, "project"), true), expected);
  });

  it("ignores malformed project config when untrusted but rejects it when trusted", () => {
    writeFixture(userFile, JSON.stringify({ models: { "p/user": { description: "User" } } }));
    const projectFile = join(root, "project", CONFIG_DIR_NAME, "subagent.json");
    writeFixture(projectFile, "{");
    assert.deepEqual(readModelChoices(cwd, false), [
      { ref: "p/user", description: "User", thinking: undefined },
    ]);
    assert.throws(
      () => readModelChoices(cwd, true),
      (error: unknown) => error instanceof Error && error.message.includes(projectFile),
    );
  });

  it("propagates malformed user config even when the project is untrusted", () => {
    writeFixture(userFile, "{");
    assert.throws(
      () => readModelChoices(cwd, false),
      (error: unknown) => error instanceof Error && error.message.includes(userFile),
    );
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
    assert.equal(lines.length, 5);
    assert.ok(lines[0]);
    assert.deepEqual(lines.slice(1), [
      "- p/plain: Plain",
      "- p/thinking (thinking high): Thinking",
      "- p/missing (unavailable now): Missing",
      "- p/both (thinking low, unavailable now): Both",
    ]);
  });

  it("emits only the instruction when no choices exist", () => {
    assert.equal(modelsPrompt([], new Set()).split("\n").length, 1);
  });
});
