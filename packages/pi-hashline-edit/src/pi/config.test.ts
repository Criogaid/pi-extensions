import { DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "./config.ts";
import { DEFAULT_CONFIG } from "./tool-factories.testing.ts";

async function withSettings(
  fn: (
    write: (settings: unknown) => Promise<void>,
    root: string,
    agentDir: string,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "hashline-config-"));
  const agentDir = join(root, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await mkdir(agentDir);
    const dir = join(root, ".pi", "extensions", "pi-hashline-edit");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "config.json");
    await fn((settings) => writeFile(path, JSON.stringify(settings)), root, agentDir);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
}

test("defaults come from the settings schema", () => {
  assert.deepEqual(DEFAULT_CONFIG, {
    enabled: true,
    actionFusion: true,
    hashLen: 4,
    shiftRadius: 15,
    read: { defaultLimit: DEFAULT_MAX_LINES, maxKiB: undefined },
    grep: { defaultLimit: 100, defaultContext: 0, regexTimeoutMs: 5_000 },
    replace: { regexTimeoutMs: 5_000 },
  });
});

test("a UTF-8 BOM preserves global settings and project replacement", () =>
  withSettings(async (_write, root, agentDir) => {
    const settings = (config: unknown) => `\uFEFF${JSON.stringify({ hashlineEdit: config })}`;
    await writeFile(join(agentDir, "settings.json"), settings({ enabled: false }));
    assert.equal(loadConfig(root).enabled, false);
    await writeFile(join(root, ".pi", "settings.json"), settings({ actionFusion: false }));
    assert.deepEqual(loadConfig(root), { ...DEFAULT_CONFIG, actionFusion: false });
  }));

test("invalid legacy leaves prevent migration without losing valid siblings", () =>
  withSettings(async (_write, root) => {
    const legacy = join(root, ".pi", "settings.json");
    const config = join(root, ".pi", "extensions", "pi-hashline-edit", "config.json");
    for (const invalid of [{ read: { maxKiB: 0 } }, { grep: [] }, { unknown: true }]) {
      const original = JSON.stringify({ hashlineEdit: { hashLen: 6, ...invalid } });
      await writeFile(legacy, original);
      assert.deepEqual(loadConfig(root), { ...DEFAULT_CONFIG, hashLen: 6 });
      assert.equal(await readFile(legacy, "utf8"), original);
      await assert.rejects(readFile(config), { code: "ENOENT" });
    }
  }));

test("invalid JSON in a new config never overwrites it or migrates legacy settings", () =>
  withSettings(async (_write, root) => {
    const legacy = join(root, ".pi", "settings.json");
    const config = join(root, ".pi", "extensions", "pi-hashline-edit", "config.json");
    const original = JSON.stringify({ hashlineEdit: { enabled: false } });
    await writeFile(legacy, original);
    await writeFile(config, "{");
    assert.throws(() => loadConfig(root));
    assert.equal(await readFile(config, "utf8"), "{");
    assert.equal(await readFile(legacy, "utf8"), original);
  }));

test("invalid new fields use defaults and prevent cleanup of a conflicting legacy key", () =>
  withSettings(async (write, root) => {
    const legacy = join(root, ".pi", "settings.json");
    const original = JSON.stringify({ hashlineEdit: { enabled: false } });
    await writeFile(legacy, original);
    await write({ hashLen: 7, read: { maxKiB: -1 } });
    assert.deepEqual(loadConfig(root), { ...DEFAULT_CONFIG, hashLen: 7 });
    assert.equal(await readFile(legacy, "utf8"), original);
  }));

test("actionFusion defaults on and honors explicit disabling", () =>
  withSettings(async (write, root) => {
    for (const [actionFusion, expected] of [
      [undefined, true],
      [false, false],
      [true, true],
      [null, true],
      ["false", true],
      [0, true],
    ]) {
      await write({ actionFusion });
      assert.deepEqual(loadConfig(root), { ...DEFAULT_CONFIG, actionFusion: expected });
    }
  }));

test("invalid or unknown settings → preserve valid leaves and default malformed values", () =>
  withSettings(async (write, root) => {
    for (const value of [3.5, -1, "4", null]) {
      await write({ hashLen: value, shiftRadius: value });
      assert.deepEqual(loadConfig(root), DEFAULT_CONFIG);
    }
    for (const rootValue of [
      null,
      [],
      42,
      "settings",
      { hashlineEdit: [] },
      { hashlineEdit: "invalid" },
    ]) {
      await write(rootValue);
      assert.deepEqual(loadConfig(root), DEFAULT_CONFIG);
    }
    await write({ hashLen: 8, shiftRadius: 0, unexpected: true });
    assert.deepEqual(loadConfig(root), { ...DEFAULT_CONFIG, hashLen: 8, shiftRadius: 0 });
  }));

test("tool groups resolve each setting independently", () =>
  withSettings(async (write, root) => {
    await write({
      read: { defaultLimit: 50, maxKiB: 0 },
      grep: { ...DEFAULT_CONFIG.grep, defaultContext: 21, defaultLimit: 7 },
      replace: "fast",
    });
    assert.deepEqual(loadConfig(root), {
      ...DEFAULT_CONFIG,
      read: { defaultLimit: 50, maxKiB: DEFAULT_CONFIG.read.maxKiB },
      grep: {
        ...DEFAULT_CONFIG.grep,
        defaultLimit: 7,
        defaultContext: DEFAULT_CONFIG.grep.defaultContext,
      },
    });
    await write({ replace: { regexTimeoutMs: 20_000 } });
    assert.equal(loadConfig(root).replace.regexTimeoutMs, 20_000);
  }));

test("project settings replace global groups while absent project settings use global values", () =>
  withSettings(async (write, root, agentDir) => {
    const globalConfig = {
      ...DEFAULT_CONFIG,
      enabled: false,
      actionFusion: false,
      hashLen: 8,
      shiftRadius: 0,
      read: { defaultLimit: 7, maxKiB: 2 },
      grep: { ...DEFAULT_CONFIG.grep, defaultLimit: 3, defaultContext: 2 },
      replace: { regexTimeoutMs: 3_000 },
    };
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ hashlineEdit: globalConfig }),
    );
    const withoutSettings = join(root, "without-settings");
    await mkdir(withoutSettings);
    assert.deepEqual(loadConfig(withoutSettings), globalConfig);
    assert.deepEqual(loadConfig(root), globalConfig);
    for (const settings of [{}, null, [], 42, "settings"]) {
      await writeFile(join(root, ".pi", "settings.json"), JSON.stringify(settings));
      assert.deepEqual(loadConfig(root), globalConfig);
    }
    await write({ read: { defaultLimit: 2 } });
    assert.deepEqual(loadConfig(root), {
      ...DEFAULT_CONFIG,
      read: { defaultLimit: 2, maxKiB: DEFAULT_CONFIG.read.maxKiB },
    });
    await write({});
    assert.deepEqual(loadConfig(root), DEFAULT_CONFIG);
  }));

test("project hashlineEdit is null → replaces global settings with defaults", () =>
  withSettings(async (_write, root, agentDir) => {
    const globalConfig = { ...DEFAULT_CONFIG, enabled: false, hashLen: 8 };
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ hashlineEdit: globalConfig }),
    );
    assert.deepEqual(loadConfig(root), globalConfig);
    await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ hashlineEdit: null }));
    assert.deepEqual(loadConfig(root), DEFAULT_CONFIG);
  }));

test("invalid tool groups default independently without discarding valid sibling groups", () =>
  withSettings(async (write, root) => {
    const configured = {
      ...DEFAULT_CONFIG,
      enabled: false,
      hashLen: 6,
      shiftRadius: 0,
      read: { defaultLimit: 2, maxKiB: 1 },
      grep: { ...DEFAULT_CONFIG.grep, defaultLimit: 3, defaultContext: 2 },
      replace: { regexTimeoutMs: 3_000 },
    };
    for (const group of ["read", "grep", "replace"] as const) {
      for (const value of [null, [], 42, "invalid", true]) {
        await write({ ...configured, [group]: value });
        assert.deepEqual(loadConfig(root), { ...configured, [group]: DEFAULT_CONFIG[group] });
      }
    }
  }));

test("tool settings accept their boundary values and default invalid leaves", () =>
  withSettings(async (write, root) => {
    const cases = [
      {
        group: "read",
        key: "defaultLimit",
        valid: [1, Number.MAX_SAFE_INTEGER],
        invalid: [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null],
      },
      { group: "read", key: "maxKiB", valid: [1, 4096], invalid: [0, 4097, 1.5, "2", null] },
      {
        group: "grep",
        key: "defaultLimit",
        valid: [1, Number.MAX_SAFE_INTEGER],
        invalid: [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null],
      },
      { group: "grep", key: "defaultContext", valid: [0, 20], invalid: [-1, 21, 1.5, "2", null] },
      {
        group: "replace",
        key: "regexTimeoutMs",
        valid: [3_000, 300_000],
        invalid: [2_999, 300_001, 3000.5, "3000", null],
      },
    ] as const;
    for (const { group, key, valid, invalid } of cases) {
      for (const value of valid) {
        await write({ [group]: { [key]: value } });
        assert.deepEqual(loadConfig(root), {
          ...DEFAULT_CONFIG,
          [group]: { ...DEFAULT_CONFIG[group], [key]: value },
        });
      }
      for (const value of invalid) {
        await write({ [group]: { [key]: value } });
        assert.deepEqual(loadConfig(root), DEFAULT_CONFIG);
      }
    }
  }));
