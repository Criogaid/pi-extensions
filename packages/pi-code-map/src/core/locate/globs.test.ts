import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { compileGlobs } from "./globs.ts";
import { scanWithNode } from "./scan-node.ts";
import { buildScanPlan } from "./scan-plan.ts";

it("accepts every file and leaves directories undecided without globs", () => {
  const filter = compileGlobs();
  assert.equal(filter.hasPositive, false);
  assert.equal(filter.matchesFile("sub/a.ts"), true);
  assert.equal(filter.dirVerdict("sub"), undefined);
});

it("defaults to inclusion with only negated globs", () => {
  const filter = compileGlobs(["!*.js", "!sub"]);
  assert.equal(filter.hasPositive, false);
  assert.equal(filter.matchesFile("a.ts"), true);
  assert.equal(filter.matchesFile("a.js"), false);
  assert.equal(filter.dirVerdict("sub"), "excluded");
  assert.equal(filter.matchesFile("sub/a.ts"), false);
});

it("requires re-including the directory itself before a child can match", () => {
  const rules = ["!sub", "sub/a.ts"];
  const excluded = compileGlobs(rules);
  assert.equal(excluded.hasPositive, true);
  assert.equal(excluded.dirVerdict("sub"), "excluded");
  assert.equal(excluded.matchesFile("sub/a.ts"), false);

  const allowed = compileGlobs([...rules, "sub"]);
  assert.equal(allowed.dirVerdict("sub"), "allowed");
  assert.equal(allowed.matchesFile("sub/a.ts"), true);
  assert.equal(allowed.matchesFile("sub/b.ts"), false);
});

it("excludes descendants with !sub/** without pruning sub", () => {
  const filter = compileGlobs(["!sub/**"]);
  assert.equal(filter.dirVerdict("sub"), undefined);
  assert.equal(filter.dirVerdict("sub/nested"), "excluded");
  assert.equal(filter.matchesFile("sub/a.ts"), false);
  assert.equal(compileGlobs(["!sub/**", "sub/a.ts"]).matchesFile("sub/a.ts"), true);
});

it("strips the trailing slash in sub/ only for directory decisions", () => {
  const filter = compileGlobs(["sub/"]);
  assert.equal(filter.dirVerdict("sub"), "allowed");
  assert.equal(filter.matchesFile("sub"), false);
  assert.equal(filter.matchesFile("sub/a.ts"), false);
});

it("excludes the directory itself with !sub/ without excluding a file named sub", () => {
  const filter = compileGlobs(["!sub/"]);
  assert.equal(filter.dirVerdict("sub"), "excluded");
  assert.equal(filter.matchesFile("sub"), true);
  assert.equal(filter.matchesFile("sub/a.ts"), false);
});

it("matches both brace alternatives but not other extensions", () => {
  const filter = compileGlobs(["*.{ts,tsx}"]);
  assert.equal(filter.matchesFile("sub/a.ts"), true);
  assert.equal(filter.matchesFile("sub/a.tsx"), true);
  assert.equal(filter.matchesFile("sub/a.js"), false);
});

it("matches one UTF-8 byte per question mark", () => {
  assert.equal(compileGlobs(["?.ts"]).matchesFile("é.ts"), false);
  assert.equal(compileGlobs(["??.ts"]).matchesFile("é.ts"), true);
});

it("ignores blank globs without turning exclusions into an allowlist", () => {
  const filter = compileGlobs(["", "!*.js", " \t"]);
  assert.equal(filter.hasPositive, false);
  assert.equal(filter.matchesFile("a.ts"), true);
  assert.equal(filter.matchesFile("a.js"), false);
  assert.equal(filter.dirVerdict(" \t"), undefined);
});

it("rejects a reversed character range at compilation before the Node scan walks", async (t) => {
  const globs = ["*.ts", "[z-a]"];
  assert.throws(() => compileGlobs(globs), SyntaxError);

  const cwd = fs.mkdtempSync(join(tmpdir(), "pi-locate-invalid-glob-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const plan = buildScanPlan(["Needle"]);
  const reads = t.mock.method(fs, "readdirSync");
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      scanWithNode({ cwd, targetPath: cwd, plan, globs, noIgnore: true, signal: undefined }),
      SyntaxError,
    );
    assert.equal(reads.mock.callCount(), 0);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});
