import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { outlineFile } from "./outline.ts";

it("invalidates an outline after a same-size edit restores the original mtime", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pi-outline-ctime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "sample.ts");
  const mtime = new Date("2020-01-01T00:00:00Z");
  fs.writeFileSync(path, "const oldName = 1;\n");
  fs.utimesSync(path, mtime, mtime);
  const stat = fs.statSync;
  const initialCtime = stat(path, { bigint: true }).ctimeNs;
  let edited = false;
  // Pin the ctime difference independently of the filesystem clock's resolution.
  const probe = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
    const stats = stat(...args);
    if (args[0] === path && stats && "ctimeNs" in stats) {
      stats.ctimeNs = initialCtime + (edited ? 1n : 0n);
    }
    return stats;
  });
  syncBuiltinESMExports();
  try {
    const before = await outlineFile(path);
    assert.deepEqual(
      before.entries.map(({ name }) => name),
      ["oldName"],
    );
    fs.writeFileSync(path, "const newName = 2;\n");
    fs.utimesSync(path, mtime, mtime);
    edited = true;
    const after = await outlineFile(path);
    assert.deepEqual(
      after.entries.map(({ name }) => name),
      ["newName"],
    );
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

it("does not cache a read made while a directory link points to a different file", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pi-outline-cache-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, "original");
  const alternate = join(dir, "alternate");
  const link = join(dir, "current");
  const path = join(link, "sample.ts");
  fs.mkdirSync(original);
  fs.mkdirSync(alternate);
  fs.writeFileSync(join(original, "sample.ts"), "const originalName = 1;\n");
  fs.writeFileSync(join(alternate, "sample.ts"), "const alternateName = 2;\n");
  fs.symlinkSync(original, link, "junction");

  const read = fs.readFileSync;
  const probe = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === path) {
      fs.unlinkSync(link);
      fs.symlinkSync(alternate, link, "junction");
    }
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    const during = await outlineFile(path);
    assert.deepEqual(
      during.entries.map(({ name }) => name),
      ["alternateName"],
    );
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  fs.unlinkSync(link);
  fs.symlinkSync(original, link, "junction");
  const restored = await outlineFile(path);
  assert.deepEqual(
    restored.entries.map(({ name }) => name),
    ["originalName"],
  );
});
