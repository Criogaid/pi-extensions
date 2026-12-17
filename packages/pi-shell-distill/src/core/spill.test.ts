import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it, type TestContext } from "node:test";
import { planSpillPath, pruneSpillDir, writePlannedSpill } from "./spill.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-spill-prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = new Date("2026-01-02T00:00:00Z");
  const save = (name: string, content: string, ageSeconds: number) => {
    const path = planSpillPath(name, dir);
    assert.equal(writePlannedSpill(path, content, dir), true);
    const modified = new Date(now.getTime() - ageSeconds * 1000);
    utimesSync(path, modified, modified);
    return basename(path);
  };
  return { dir, nowMs: now.getTime(), save };
}

it("keeps the newest owned spill files up to the file-count cap", (t) => {
  const { dir, nowMs, save } = setup(t);
  save("a-old", "older", 3);
  const middle = save("b-middle", "middle", 2);
  const newest = save("z-new", "newest", 1);
  writeFileSync(join(dir, "unrelated.log"), "keep me");

  assert.equal(pruneSpillDir(dir, { nowMs, maxFiles: 2 }), 1);
  assert.deepEqual(readdirSync(dir).sort(), [middle, newest, "unrelated.log"].sort());
});

it("counts UTF-8 bytes against the spill budget and keeps the newest files that fit", (t) => {
  const { dir, nowMs, save } = setup(t);
  save("a-old", "界", 3);
  const middle = save("b-middle", "界", 2);
  const newest = save("z-new", "界", 1);

  assert.equal(pruneSpillDir(dir, { nowMs, maxTotalBytes: 6 }), 1);
  assert.deepEqual(readdirSync(dir).sort(), [middle, newest].sort());
});

it("keeps the previous raw output when a planned spill path already exists", (t) => {
  const { dir } = setup(t);
  const path = planSpillPath("bash", dir);
  writeFileSync(path, "previous command output");

  assert.equal(writePlannedSpill(path, "new command output", dir), false);
  assert.equal(readFileSync(path, "utf8"), "previous command output");
});
