import "../setup.testing.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { configPath, isValidCollapseKeySpec, loadSettings } from "./config.ts";

function writeConfig(value: unknown, path = configPath()) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}
describe("strict configuration", () => {
  it("uses defaults only when a file or supported field is absent", () => {
    const initial = loadSettings();
    writeConfig({
      taskContext: false,
      collapseKey: "off",
      guidance: { TaskWrite: { promptGuidelines: [] } },
    });
    assert.deepEqual(loadSettings(), {
      ...initial,
      taskContext: false,
      collapseKey: "off",
      guidance: { TaskWrite: { promptGuidelines: [] } },
    });
  });
  for (const value of [
    { resumeContext: false },
    { taskReminder: false },
    { guidance: { TaskCreate: {} } },
    { taskContext: "false" },
    { maxWidgetLines: 2 },
    { maxWidgetLines: 3.5 },
    { collapseKey: "ctr+]" },
    { collapseKey: " ALT+O " },
    { collapseKey: "+a" },
    { collapseKey: "a+" },
    { collapseKey: "a++b" },
    { unknown: true },
    { guidance: { TaskRead: { unknown: "x" } } },
    { guidance: { TaskWrite: { description: "" } } },
    null,
    [],
    42,
    "{broken",
  ]) {
    it(`rejects invalid config without rewriting it: ${JSON.stringify(value)}`, () => {
      const path = writeConfig(value);
      const before = readFileSync(path, "utf8");
      assert.throws(() => loadSettings());
      assert.equal(readFileSync(path, "utf8"), before);
    });
  }
  it("names removed fields in the error", () => {
    writeConfig({ resumeContext: true });
    assert.throws(() => loadSettings(), /resumeContext/);
  });
  for (const [xdg, directory] of [
    [undefined, ".config"],
    ["relative", ".config"],
    ["~/custom", "custom"],
    ["~", ""],
    [join(homedir(), "isolated-xdg"), "isolated-xdg"],
  ] as const) {
    it(`migrates the legacy file for XDG_CONFIG_HOME=${xdg} into the agent directory`, () => {
      if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg;
      try {
        const legacy = writeConfig(
          { taskContext: false },
          join(homedir(), directory, "pi-todos", "config.json"),
        );
        const target = join(homedir(), "agent", "extensions", "pi-todos", "config.json");
        assert.equal(loadSettings().taskContext, false);
        assert.equal(existsSync(legacy), false);
        assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { taskContext: false });
        assert.equal(loadSettings().taskContext, false);
      } finally {
        delete process.env.XDG_CONFIG_HOME;
      }
    });
  }
  it("ignores the fallback file when an absolute XDG directory is selected", () => {
    const legacy = writeConfig(
      { taskContext: false },
      join(homedir(), ".config", "pi-todos", "config.json"),
    );
    process.env.XDG_CONFIG_HOME = join(homedir(), "empty-xdg");
    try {
      assert.equal(loadSettings().taskContext, true);
      assert.equal(existsSync(legacy), true);
    } finally {
      delete process.env.XDG_CONFIG_HOME;
    }
  });
  it("uses the agent config in preference to a conflicting legacy file", () => {
    writeConfig({ maxWidgetLines: 8 });
    writeConfig({ maxWidgetLines: 9 }, join(homedir(), ".config", "pi-todos", "config.json"));
    assert.equal(loadSettings().maxWidgetLines, 8);
  });
  it("validates shortcut semantics before migrating the legacy file", () => {
    const legacy = writeConfig(
      { collapseKey: "ctr+]" },
      join(homedir(), ".config", "pi-todos", "config.json"),
    );
    assert.throws(() => loadSettings(), /collapseKey/);
    assert.equal(existsSync(legacy), true);
    assert.equal(existsSync(configPath()), false);
  });
  it("loads a valid modifier combination", () => {
    writeConfig({ collapseKey: "ctrl+shift+t" });
    assert.equal(loadSettings().collapseKey, "ctrl+shift+t");
  });
  for (const key of ["ctrl+shift+t", "alt+o", "escape", "f12", "ctrl+]", "super+alt+enter"]) {
    it(`accepts key ${key}`, () => assert.equal(isValidCollapseKeySpec(key), true));
  }
  for (const key of [
    "",
    "+",
    "ctrl+",
    "ctrl++t",
    "win+t",
    "ctrl+ctrl+t",
    "ctr+t",
    "f13",
    '"',
    'ctrl+"',
    "ctrl+escape",
    "alt+esc",
  ]) {
    it(`rejects key ${key}`, () => assert.equal(isValidCollapseKeySpec(key), false));
  }
});
