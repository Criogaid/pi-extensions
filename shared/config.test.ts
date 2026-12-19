import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import lockfile from "proper-lockfile";
import { pluginConfigPath, readPluginConfig } from "./config.ts";

function fixture(t: TestContext) {
  const baseDir = mkdtempSync(join(tmpdir(), "pi-config-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const plugin = "pi-todos";
  const file = pluginConfigPath(baseDir, plugin);
  const legacyFile = join(baseDir, "old.json");
  const source = {
    baseDir,
    plugin,
    legacyFile,
    parse(value: unknown) {
      assert(value !== null && typeof value === "object" && "enabled" in value);
      assert.equal(typeof value.enabled, "boolean");
      return value.enabled;
    },
  };
  return { file, legacyFile, source };
}

test("one settings migration keeps unrelated Pi settings and the next plugin's fields", (t) => {
  const { file, legacyFile, source } = fixture(t);
  const settings = { theme: "dark", first: { enabled: false }, second: { enabled: true } };
  writeFileSync(legacyFile, `\uFEFF${JSON.stringify(settings)}`);
  assert.equal(readPluginConfig({ ...source, legacyKey: "first" }), false);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings.first);
  assert.deepEqual(JSON.parse(readFileSync(legacyFile, "utf8")), {
    theme: "dark",
    second: settings.second,
  });
  assert.equal(readPluginConfig({ ...source, plugin: "pi-other", legacyKey: "second" }), true);
  assert.deepEqual(JSON.parse(readFileSync(legacyFile, "utf8")), { theme: "dark" });
  assert.equal(readPluginConfig({ ...source, legacyKey: "first" }), false);
});

test("conflicting standalone file is removed only after the replacement validates", (t) => {
  const { file, legacyFile, source } = fixture(t);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(legacyFile, "{");
  writeFileSync(file, "{}");
  assert.throws(() => readPluginConfig(source));
  assert.equal(readFileSync(legacyFile, "utf8"), "{");
  writeFileSync(file, '{"enabled":true}');
  assert.equal(readPluginConfig(source), true);
  assert.equal(existsSync(legacyFile), false);
});

test("an unreadable legacy config is preserved and only fails without a current config", (t) => {
  for (const legacyKey of [undefined, "todos"]) {
    for (const kind of ["invalid UTF-8", "directory"]) {
      const { file, legacyFile, source } = fixture(t);
      const options = { ...source, legacyKey };
      const bytes = Buffer.from([0xff]);
      if (kind === "directory") mkdirSync(legacyFile);
      else writeFileSync(legacyFile, bytes);

      assert.throws(() => readPluginConfig(options), kind);
      assert.equal(existsSync(file), false);

      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"enabled":false}');
      const warn = t.mock.method(console, "warn", () => {});
      try {
        assert.equal(readPluginConfig(options), false, kind);
        assert.equal(warn.mock.callCount(), 1);
      } finally {
        warn.mock.restore();
      }
      if (kind === "directory") assert(statSync(legacyFile).isDirectory());
      else assert.deepEqual(readFileSync(legacyFile), bytes);
    }
  }
});

test("a shared XDG and extensions directory never causes the new file to delete itself", (t) => {
  const { file, source } = fixture(t);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{"enabled":false}');
  assert.equal(readPluginConfig({ ...source, legacyFile: file }), false);
  assert.equal(readFileSync(file, "utf8"), '{"enabled":false}');
});

test("a busy Pi settings lock defers cleanup and the next read retries", (t) => {
  const { file, legacyFile, source } = fixture(t);
  writeFileSync(legacyFile, '{"enabled":true}');
  const warn = t.mock.method(console, "warn", () => {});
  const release = lockfile.lockSync(legacyFile, { realpath: false });
  try {
    assert.equal(readPluginConfig(source), true);
    assert.equal(existsSync(file), false);
    assert.equal(warn.mock.callCount(), 1);
  } finally {
    release();
  }
  assert.equal(readPluginConfig(source), true);
  assert.equal(existsSync(legacyFile), false);
  assert.equal(existsSync(file), true);
});
