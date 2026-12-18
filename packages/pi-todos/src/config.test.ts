import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { configPath, isValidCollapseKeySpec, loadSettings } from "./config.js";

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
    expect(loadSettings()).toEqual({
      ...initial,
      taskContext: false,
      collapseKey: "off",
      guidance: { TaskWrite: { promptGuidelines: [] } },
    });
  });
  it.each([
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
  ])("rejects invalid config without rewriting it: %j", (value) => {
    const path = writeConfig(value);
    const before = readFileSync(path, "utf8");
    expect(() => loadSettings()).toThrow();
    expect(readFileSync(path, "utf8")).toBe(before);
  });
  it("names removed fields in the error", () => {
    writeConfig({ resumeContext: true });
    expect(() => loadSettings()).toThrow(/resumeContext/);
  });
  it.each([
    [undefined, ".config"],
    ["relative", ".config"],
    ["~/custom", "custom"],
    ["~", ""],
    [join(homedir(), "isolated-xdg"), "isolated-xdg"],
  ] as const)(
    "migrates the legacy file for XDG_CONFIG_HOME=%s into the agent directory",
    (xdg, directory) => {
      vi.stubEnv("XDG_CONFIG_HOME", xdg);
      try {
        const legacy = writeConfig(
          { taskContext: false },
          join(homedir(), directory, "pi-todos", "config.json"),
        );
        const target = join(homedir(), "agent", "extensions", "pi-todos", "config.json");
        expect(loadSettings().taskContext).toBe(false);
        expect(existsSync(legacy)).toBe(false);
        expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ taskContext: false });
        expect(loadSettings().taskContext).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it("ignores the fallback file when an absolute XDG directory is selected", () => {
    const legacy = writeConfig(
      { taskContext: false },
      join(homedir(), ".config", "pi-todos", "config.json"),
    );
    vi.stubEnv("XDG_CONFIG_HOME", join(homedir(), "empty-xdg"));
    try {
      expect(loadSettings().taskContext).toBe(true);
      expect(existsSync(legacy)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("uses the agent config in preference to a conflicting legacy file", () => {
    writeConfig({ maxWidgetLines: 8 });
    writeConfig({ maxWidgetLines: 9 }, join(homedir(), ".config", "pi-todos", "config.json"));
    expect(loadSettings().maxWidgetLines).toBe(8);
  });
  it("validates shortcut semantics before migrating the legacy file", () => {
    const legacy = writeConfig(
      { collapseKey: "ctr+]" },
      join(homedir(), ".config", "pi-todos", "config.json"),
    );
    expect(() => loadSettings()).toThrow(/collapseKey/);
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(configPath())).toBe(false);
  });
  it("loads a valid modifier combination", () => {
    writeConfig({ collapseKey: "ctrl+shift+t" });
    expect(loadSettings().collapseKey).toBe("ctrl+shift+t");
  });
  it.each(["ctrl+shift+t", "alt+o", "escape", "f12", "ctrl+]", "super+alt+enter"])(
    "accepts key %s",
    (key) => expect(isValidCollapseKeySpec(key)).toBe(true),
  );
  it.each([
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
  ])("rejects key %s", (key) => expect(isValidCollapseKeySpec(key)).toBe(false));
});
