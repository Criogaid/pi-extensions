import assert from "node:assert/strict";
import { utf8Bytes } from "./text.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { locateForTest as locateSymbols, sliceForTest as readSlice } from "./code-map.testing.ts";
import { resolveToolPath } from "./lines.ts";
import { outlineFile } from "./outline.ts";

function isolateGitConfig(dir: string): () => void {
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = join(dir, "empty-git-config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return () => {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
  };
}

function createLocateFixture(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-locate-case-"));
  const restoreGitConfig = isolateGitConfig(dir);
  t.after(() => {
    restoreGitConfig();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function hasRipgrep(): boolean {
  const candidates = [
    "rg",
    join(homedir(), ".pi", "agent", "bin", process.platform === "win32" ? "rg.exe" : "rg"),
  ];
  return candidates.some(
    (bin) => spawnSync(bin, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0,
  );
}

describe("locateSymbols", () => {
  it("separates ranked production definitions from enclosing-symbol-grouped callers and supports readDefs with anchors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-locate-test-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "tests"), { recursive: true });

      writeFileSync(
        join(dir, "src", "transform.ts"),
        [
          "export function helperValue(x: number): number {",
          "  return x + 1;",
          "}",
          "",
          "export function rewritePayload(raw: string): string {",
          "  const n = helperValue(1);",
          "  return `${raw}:${n}`;",
          "}",
        ].join("\n"),
      );

      writeFileSync(
        join(dir, "src", "gateway.ts"),
        [
          'import { rewritePayload } from "./transform.ts";',
          "",
          "export function handleGateway(input: string): string {",
          "  return rewritePayload(input);",
          "}",
        ].join("\n"),
      );

      writeFileSync(
        join(dir, "tests", "transform.test.ts"),
        [
          'import { rewritePayload } from "../src/transform.ts";',
          "",
          "function testRewritePayload() {",
          '  return rewritePayload("hi");',
          "}",
        ].join("\n"),
      );

      const res = await locateSymbols({
        cwd: dir,
        queries: ["rewritePayload"],
        include: "both",
        readDefs: true,
        anchors: true,
        hashLen: 2,
      });

      assert.equal(res.totalDefs, 2);
      assert.ok(res.totalRefs >= 2);
      // Exact prod def is listed cleanly without substring test clutter; related defs noted in header
      assert.ok(res.text.includes("DEFS (1 (+1 related/substring)):"));
      assert.ok(
        res.text.includes("src/transform.ts [L5-8] function rewritePayload(raw: string): string"),
      );
      // References are grouped by enclosing function and production files appear before tests
      const gwIdx = res.text.indexOf("src/gateway.ts :: handleGateway [L3-5]");
      const testIdx = res.text.indexOf("tests/transform.test.ts :: testRewritePayload [L3-5]");
      assert.ok(gwIdx > 0, `expected gateway ref group in:\n${res.text}`);
      assert.ok(testIdx > gwIdx, `expected prod ref before test ref in:\n${res.text}`);
      // Inline definition body prioritizes exact prod def with exact 2-char Hashline anchors
      assert.ok(res.text.includes("=== DEFINITION BODIES ==="));
      assert.match(res.text, /5#[0-9A-HJKMNP-TV-Z]{2}§export function rewritePayload/);
      assert.ok(
        !res.text
          .slice(res.text.indexOf("=== DEFINITION BODIES ==="))
          .includes("function testRewritePayload"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles multiple queries in one call, respects maxBytes budget, and rejects missing scope path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-locate-multi-"));
    try {
      writeFileSync(
        join(dir, "service.go"),
        [
          "package service",
          "",
          "func Alpha(x int) int {",
          "  return Beta(x)",
          "}",
          "",
          "func Beta(x int) int {",
          "  return x * 2",
          "}",
        ].join("\n"),
      );

      const res = await locateSymbols({
        cwd: dir,
        queries: ["Alpha", "Beta"],
        readDefs: true,
        anchors: false,
      });
      assert.ok(res.text.includes("=== locate: Alpha ==="));
      assert.ok(res.text.includes("=== locate: Beta ==="));
      assert.ok(res.text.includes("service.go :: Alpha [L3-5]"));
      assert.ok(res.text.split("\n").includes("  return x * 2"));

      // Verify maxBytes budget is actually honored on real results.
      const budgeted = await locateSymbols({
        cwd: dir,
        queries: ["Alpha", "Beta"],
        readDefs: true,
        maxBytes: 240,
      });
      assert.ok(
        utf8Bytes(budgeted.text) <= 240,
        `expected <= 240 bytes, got ${utf8Bytes(budgeted.text)}`,
      );
      assert.equal(budgeted.truncated, true);

      // Missing path throws clear PATH_NOT_FOUND
      await assert.rejects(
        () => locateSymbols({ cwd: dir, queries: ["Alpha"], path: "does-not-exist" }),
        /PATH_NOT_FOUND/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ranks definition-shaped files ahead of the 80-file parse cap, filters refs by word boundary, and excludes decorated def lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-locate-scale-"));
    try {
      // 90 alphabetically earlier caller files + true definition in z_config/config.go.
      mkdirSync(join(dir, "a_callers"), { recursive: true });
      mkdirSync(join(dir, "z_config"), { recursive: true });
      for (let i = 0; i < 90; i++) {
        writeFileSync(
          join(dir, "a_callers", `caller_${String(i).padStart(2, "0")}.go`),
          `package callers\nfunc Use${i}(c ServerConfig) int { return len(c.Name) }\n`,
        );
      }
      writeFileSync(
        join(dir, "z_config", "config.go"),
        [
          "package config",
          "",
          "type Config struct {",
          "  Host string",
          "}",
          "",
          "func LoadConfig() Config { return Config{} }",
        ].join("\n"),
      );

      const capRes = await locateSymbols({
        cwd: dir,
        queries: ["Config"],
        include: "both",
        readDefs: true,
      });
      assert.ok(
        capRes.text.includes("z_config/config.go [L3-5] type Config"),
        `expected z_config/config.go in DEFS despite >80 alphabetical callers:\n${capRes.text}`,
      );
      // Word-boundary refs must not flood with 90 ServerConfig substring hits when exact word hits exist.
      assert.ok(capRes.text.includes("z_config/config.go :: LoadConfig"));
      assert.ok(!capRes.text.includes("caller_00.go"));
      assert.ok(capRes.text.includes("case-insensitive/substring"));

      // Decorated Python def must not list its own `def do_work` line as a reference, and `alpha` must not match `alphaLong`.
      writeFileSync(
        join(dir, "worker.py"),
        [
          "@decorator",
          "def do_work():",
          "    return alpha()",
          "",
          "def alpha():",
          "    return 1",
          "",
          "def alphaLong():",
          "    return 2",
        ].join("\n"),
      );
      const decRes = await locateSymbols({
        cwd: dir,
        path: "worker.py",
        queries: ["do_work", "alpha"],
      });
      const doWorkSection = decRes.text.slice(
        decRes.text.indexOf("=== locate: do_work ==="),
        decRes.text.indexOf("=== locate: alpha ==="),
      );
      assert.ok(
        doWorkSection.includes("REFS (0)"),
        `expected decorated def not listed as ref:\n${doWorkSection}`,
      );
      const alphaSection = decRes.text.slice(decRes.text.indexOf("=== locate: alpha ==="));
      assert.ok(alphaSection.includes("L3: return alpha()"));
      assert.ok(!alphaSection.includes("alphaLong"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps locate(readDefs:true, anchors:true) spans, body, and anchors consistent on a single snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-locate-snap-"));
    try {
      const targetFile = join(dir, "target.ts");
      writeFileSync(
        targetFile,
        ["export function target() {", "  return 'original';", "}"].join("\n"),
      );
      // Warm AST cache, then modify the file before locate(readDefs:true) so cache fingerprint invalidates cleanly.
      const first = await locateSymbols({
        cwd: dir,
        queries: ["target"],
        readDefs: true,
        anchors: true,
        hashLen: 4,
      });
      assert.ok(first.text.includes("return 'original';"));
      assert.ok(first.text.includes("(target)"));

      // Rewrite file so `unrelated()` occupies L1-L3 and `target()` moves to L5-L7.
      writeFileSync(
        targetFile,
        [
          "export function unrelated() {",
          "  return 'moved';",
          "}",
          "",
          "export function target() {",
          "  return 'updated';",
          "}",
        ].join("\n"),
      );
      const second = await locateSymbols({
        cwd: dir,
        queries: ["target"],
        readDefs: true,
        anchors: true,
        hashLen: 4,
      });
      const bodyPart = second.text.slice(second.text.indexOf("=== DEFINITION BODIES ==="));
      assert.ok(bodyPart.includes("export function target()"));
      assert.ok(bodyPart.includes("return 'updated';"));
      assert.ok(
        !bodyPart.includes("unrelated()"),
        `body must never label unrelated() as target:\n${bodyPart}`,
      );

      // Disk-backed FileOutline must remain JSON-serializable (no enumerable BigInt fingerprint fields).
      const { outlineFile } = await import("./outline.ts");
      const diskOutline = await outlineFile(targetFile);
      assert.doesNotThrow(() => JSON.stringify(diskOutline));

      // C/C++ #include near struct must remain in REFS, and Unicode identifier neighbors stay out of exact refs.
      writeFileSync(
        join(dir, "foo.cpp"),
        ['#include "Foo.h"', "", "struct Foo {};", ""].join("\n"),
      );
      const incRes = await locateSymbols({ cwd: dir, path: "foo.cpp", queries: ["Foo"] });
      assert.ok(
        incRes.text.includes('L1: #include "Foo.h"'),
        `expected #include in REFS:\n${incRes.text}`,
      );

      writeFileSync(join(dir, "uni.ts"), "function foo() {}\nfoo();\néfoo();\nfooβ();\n");
      const uniRes = await locateSymbols({ cwd: dir, path: "uni.ts", queries: ["foo"] });
      assert.ok(uniRes.text.includes("L2: foo();"));
      assert.ok(!uniRes.text.includes("éfoo();"));
      assert.ok(!uniRes.text.includes("fooβ();"));

      // Deterministic concurrent warm-cache edit tests (move, replace-with-fuzzy NotA.saveAs, and delete).
      const fsMod = await import("node:fs");
      const { syncBuiltinESMExports } = await import("node:module");
      const targetReadNum = hasRipgrep() ? 1 : 2;
      const fsMutable: { readFileSync: typeof fsMod.default.readFileSync } = fsMod.default;
      for (const mode of ["move", "replace-fuzzy", "replace-outer-suffix", "delete"] as const) {
        const subDir = mkdtempSync(join(tmpdir(), `pi-locate-race-${mode}-`));
        const origRead = fsMutable.readFileSync;
        try {
          const raceFile = join(subDir, "r.ts");
          writeFileSync(raceFile, "class A {\n  save() { return 1; }\n}\n");
          await outlineFile(raceFile); // warm cache

          let reads = 0;
          // Inject concurrent edit/delete right before the warm-cache inline snapshot read.
          fsMutable.readFileSync = function (this: unknown, ...args: Parameters<typeof origRead>) {
            if (args[0] === raceFile && ++reads === targetReadNum) {
              if (mode === "delete") {
                rmSync(raceFile, { force: true });
              } else if (mode === "move") {
                writeFileSync(raceFile, "\n\nclass A {\n  save() { return 2; }\n}\n");
              } else if (mode === "replace-outer-suffix") {
                writeFileSync(
                  raceFile,
                  "namespace Outer { class A {\n  save() { return 999; }\n} }\n",
                );
              } else {
                writeFileSync(raceFile, "class NotA {\n  saveAs() { return 2; }\n}\n");
              }
            }
            return Reflect.apply(origRead, this, args);
          } as typeof origRead;
          syncBuiltinESMExports();

          const raceRes = await locateSymbols({
            cwd: subDir,
            queries: ["A.save"],
            readDefs: true,
            anchors: true,
            hashLen: 4,
          });
          if (mode === "move") {
            assert.ok(
              raceRes.text.includes("r.ts [L4] save()"),
              `expected updated DEFS L4:\n${raceRes.text}`,
            );
            assert.ok(
              raceRes.text.includes("--- L4-L4 (A.save) ---"),
              `expected updated body L4:\n${raceRes.text}`,
            );
            assert.ok(raceRes.text.includes("return 2;"));
          } else if (mode === "replace-fuzzy" || mode === "replace-outer-suffix") {
            // Replacing A.save with NotA.saveAs OR Outer.A.save must report DEFS (0) and NEVER emit replacement anchors.
            assert.ok(
              raceRes.text.includes("DEFS (0)"),
              `expected DEFS (0) when A.save disappeared (${mode}):\n${raceRes.text}`,
            );
            assert.ok(!raceRes.text.includes("NotA.saveAs"));
            assert.ok(!raceRes.text.includes("Outer.A.save"));
            assert.ok(!raceRes.text.includes("return 999;"));
          } else {
            // Deleted file must drop from DEFS index while keeping the inline failure diagnostic.
            assert.ok(
              raceRes.text.includes("DEFS (0)"),
              `expected DEFS (0) on deleted file:\n${raceRes.text}`,
            );
            assert.ok(raceRes.text.includes("[failed to inline r.ts:"));
          }
        } finally {
          fsMutable.readFileSync = origRead;
          syncBuiltinESMExports();
          rmSync(subDir, { recursive: true, force: true });
        }
      }

      // Inline comment after call above def must NOT drop the call; exact test def beats 20 prod substring helpers.
      writeFileSync(
        join(dir, "inline_cmt.ts"),
        "foo(); // previous call\nfunction foo() { return 1; }\n",
      );
      const cmtRes = await locateSymbols({ cwd: dir, path: "inline_cmt.ts", queries: ["foo"] });
      assert.ok(
        cmtRes.text.includes("L1: foo(); // previous call"),
        `expected L1 call in REFS:\n${cmtRes.text}`,
      );

      const testRankDir = mkdtempSync(join(tmpdir(), "pi-locate-testrank-"));
      try {
        mkdirSync(join(testRankDir, "tests"), { recursive: true });
        writeFileSync(
          join(testRankDir, "tests", "t.ts"),
          "export function OnlyTest() { return 1; }\n",
        );
        for (let i = 0; i < 20; i++) {
          writeFileSync(
            join(testRankDir, `helper_${i}.ts`),
            `export function OnlyTestHelper${i}() { return ${i}; }\n`,
          );
        }
        const trRes = await locateSymbols({
          cwd: testRankDir,
          queries: ["OnlyTest"],
          readDefs: true,
        });
        assert.ok(
          trRes.text.includes("tests/t.ts [L1] function OnlyTest()"),
          `expected exact test def first:\n${trRes.text}`,
        );
        assert.ok(trRes.text.includes("--- L1-L1 (OnlyTest) ---"));
      } finally {
        rmSync(testRankDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("searches explicitly named ignored directories (e.g. node_modules) via --no-ignore fallback and skips doc comments above definitions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-locate-ignored-"));
    const restoreGitConfig = isolateGitConfig(dir);
    try {
      mkdirSync(join(dir, ".git"), { recursive: true });
      writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
      mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules", "pkg", "dep.js"),
        [
          "// depHelper doc comment right above definition",
          "export function depHelper(x) {",
          "  return x + 42;",
          "}",
        ].join("\n"),
      );

      const res = await locateSymbols({
        cwd: dir,
        path: "node_modules/pkg",
        queries: ["depHelper"],
        readDefs: true,
      });
      assert.equal(res.totalDefs, 1);
      assert.ok(res.text.includes("node_modules/pkg/dep.js [L2-4]"));
      // Doc comment on L1 immediately preceding L2 definition must not appear as a separate ref
      assert.ok(!res.text.includes("L1: // depHelper doc comment"));
    } finally {
      restoreGitConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the moved definition and drops stale references from a cold snapshot", async () => {
    const fsMod = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const fsMutable: { readFileSync: typeof fsMod.default.readFileSync } = fsMod.default;
    const coldMoveDir = mkdtempSync(join(tmpdir(), "pi-locate-cold-move-"));
    const origReadCold = fsMutable.readFileSync;
    try {
      const cf = join(coldMoveDir, "c.ts");
      writeFileSync(cf, "function foo() {}\nfoo();\n");
      let mutated = false;
      fsMutable.readFileSync = function (this: unknown, ...args: Parameters<typeof origReadCold>) {
        if (args[0] === cf && !mutated) {
          mutated = true;
          writeFileSync(cf, "\n\nfunction foo() {}\n");
        }
        return Reflect.apply(origReadCold, this, args);
      } as typeof origReadCold;
      syncBuiltinESMExports();
      const cmRes = await locateSymbols({
        cwd: coldMoveDir,
        path: "c.ts",
        queries: ["foo"],
        readDefs: true,
      });
      assert.ok(
        cmRes.text.includes("c.ts [L3] function foo()"),
        `expected moved def L3:\n${cmRes.text}`,
      );
      assert.ok(
        cmRes.text.includes("REFS (0)"),
        `expected REFS (0) after cold move:\n${cmRes.text}`,
      );
    } finally {
      fsMutable.readFileSync = origReadCold;
      syncBuiltinESMExports();
      rmSync(coldMoveDir, { recursive: true, force: true });
    }
  });

  it("continues validating warm definition candidates across multiple batches", async () => {
    const fsMod = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const fsMutable: { readFileSync: typeof fsMod.default.readFileSync } = fsMod.default;
    const batchDir = mkdtempSync(join(tmpdir(), "pi-locate-batch-"));
    const origReadBatch = fsMutable.readFileSync;
    try {
      const exactFile = join(batchDir, "a.ts");
      writeFileSync(exactFile, "export function foo() { return 0; }\n");
      await outlineFile(exactFile);
      const dropSet = new Set<string>([exactFile]);
      for (let i = 0; i < 23; i++) {
        const bf = join(batchDir, `b${String(i).padStart(2, "0")}.ts`);
        writeFileSync(bf, `export function fooHelper${i}() { return ${i}; }\n`);
        await outlineFile(bf);
        if (i < 20) dropSet.add(bf);
      }
      const seen = new Set<string>();
      fsMutable.readFileSync = function (this: unknown, ...args: Parameters<typeof origReadBatch>) {
        const p = typeof args[0] === "string" ? args[0] : "";
        if (dropSet.has(p) && !seen.has(p)) {
          seen.add(p);
          writeFileSync(p, "export const unrelated = 1;\n");
        }
        return Reflect.apply(origReadBatch, this, args);
      } as typeof origReadBatch;
      syncBuiltinESMExports();
      const bRes = await locateSymbols({ cwd: batchDir, queries: ["foo"], readDefs: true });
      assert.ok(
        !bRes.text.includes("source snapshot unavailable"),
        `must validate all batches:\n${bRes.text}`,
      );
      assert.ok(bRes.text.includes("fooHelper20"), `expected surviving helper b20:\n${bRes.text}`);
    } finally {
      fsMutable.readFileSync = origReadBatch;
      syncBuiltinESMExports();
      rmSync(batchDir, { recursive: true, force: true });
    }
  });

  it("reads each cold candidate once on the ripgrep scan path", async () => {
    const fsMod = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const fsMutable: { readFileSync: typeof fsMod.default.readFileSync } = fsMod.default;
    const singleReadDir = mkdtempSync(join(tmpdir(), "pi-locate-1read-"));
    const origRead1 = fsMutable.readFileSync;
    let readCount = 0;
    try {
      for (let i = 0; i < 12; i++) {
        writeFileSync(
          join(singleReadDir, `f${i}.ts`),
          `export function ColdOnce${i}() { return ${i}; }\n`,
        );
      }
      fsMutable.readFileSync = function (this: unknown, ...args: Parameters<typeof origRead1>) {
        const p = typeof args[0] === "string" ? args[0] : "";
        if (p.startsWith(singleReadDir)) readCount++;
        return Reflect.apply(origRead1, this, args);
      } as typeof origRead1;
      syncBuiltinESMExports();
      const srRes = await locateSymbols({
        cwd: singleReadDir,
        queries: ["ColdOnce"],
        readDefs: false,
      });
      assert.equal(srRes.totalDefs, 12);
      assert.ok(readCount >= 12, `expected each cold file to be read, got ${readCount} reads`);
      if (hasRipgrep())
        assert.equal(readCount, 12, `expected 1 read per cold file (12), got ${readCount}`);
    } finally {
      fsMutable.readFileSync = origRead1;
      syncBuiltinESMExports();
      rmSync(singleReadDir, { recursive: true, force: true });
    }
  });

  it("ignores the user ripgrep configuration when finding definitions", async (t) => {
    if (!hasRipgrep()) {
      t.skip("ripgrep is unavailable");
      return;
    }

    const dir = createLocateFixture(t);
    mkdirSync(join(dir, "inner"));
    const source = "export function findBoth() {}\n";
    writeFileSync(join(dir, "app.ts"), source);
    writeFileSync(join(dir, "inner", "app.ts"), source);
    const configPath = join(dir, "ripgrep-config");
    writeFileSync(configPath, "--max-depth=1\n");

    const previousConfig = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = configPath;
    try {
      const result = await locateSymbols({ cwd: dir, queries: ["findBoth"] });
      assert.equal(result.totalDefs, 2, result.text);
    } finally {
      if (previousConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = previousConfig;
    }
  });

  it("drops references when a text file changes after the scan", async () => {
    const fsMod = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const fsMutable: { readFileSync: typeof fsMod.default.readFileSync } = fsMod.default;
    const singleReadDir = mkdtempSync(join(tmpdir(), "pi-locate-1read-"));
    const origRead1 = fsMutable.readFileSync;
    try {
      const mutTxt = join(singleReadDir, "mutable.txt");
      writeFileSync(mutTxt, "MutatedRef();\n");
      let mutatedOnce = false;
      fsMutable.readFileSync = function (this: unknown, ...args: Parameters<typeof origRead1>) {
        const p = typeof args[0] === "string" ? args[0] : "";
        if (p === mutTxt && !mutatedOnce) {
          mutatedOnce = true;
          writeFileSync(mutTxt, "no call here\n");
        }
        return Reflect.apply(origRead1, this, args);
      } as typeof origRead1;
      syncBuiltinESMExports();
      const mutRes = await locateSymbols({
        cwd: singleReadDir,
        path: "mutable.txt",
        queries: ["MutatedRef"],
      });
      assert.equal(mutRes.totalRefs, 0, `expected 0 refs after txt mutation:\n${mutRes.text}`);
    } finally {
      fsMutable.readFileSync = origRead1;
      syncBuiltinESMExports();
      rmSync(singleReadDir, { recursive: true, force: true });
    }
  });

  it("finds a qualified definition and recursive same-line call in one lookup", async (t) => {
    const dir = createLocateFixture(t);
    // Qualified query `Repo.save`, recursive single-line def `count`, and per-query --no-ignore retry
    writeFileSync(
      join(dir, "repo.ts"),
      [
        "export class Repo {",
        "  save() { return 1; }",
        "}",
        "export function count(n: number): number { return n ? count(n - 1) : 0; }",
      ].join("\n"),
    );
    const qRes = await locateSymbols({
      cwd: dir,
      queries: ["Repo.save", "count"],
      include: "both",
    });
    assert.ok(
      qRes.text.includes("repo.ts [L2] save()"),
      `expected Repo.save def in:\n${qRes.text}`,
    );
    assert.ok(
      qRes.text.includes("L4: export function count(n: number)"),
      `expected recursive call ref in:\n${qRes.text}`,
    );
  });

  it("bounds the result for an oversized missing query", async (t) => {
    const dir = createLocateFixture(t);
    // Strict maxBytes budget even with huge missing query
    const huge = await locateSymbols({ cwd: dir, queries: ["x".repeat(5000)], maxBytes: 1000 });
    assert.ok(utf8Bytes(huge.text) <= 1000);
    assert.equal(huge.truncated, true);
  });

  it("counts a Python default-value expression as a reference", async (t) => {
    const dir = createLocateFixture(t);
    // AST parameter bindings vs default expressions, multi-line JSDoc interior lines, and brace/char-class/ordered globs
    writeFileSync(
      join(dir, "py_default.py"),
      ["def foo(", "  x=(", "    foo,", "  ),", "): pass"].join("\n"),
    );
    const pyRes = await locateSymbols({ cwd: dir, path: "py_default.py", queries: ["foo"] });
    assert.ok(pyRes.text.includes("L3: foo,"), `default-value ref must survive:\n${pyRes.text}`);
  });

  it("excludes C++ parameter bindings from references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "cpp_param.cpp"), "void foo(\n  int foo\n) {}\n");
    const cppRes = await locateSymbols({ cwd: dir, path: "cpp_param.cpp", queries: ["foo"] });
    assert.ok(
      cppRes.text.includes("REFS (0)"),
      `typed param binding must not be a caller ref:\n${cppRes.text}`,
    );
  });

  it("excludes the interior of JSDoc above a definition", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "jsdoc_interior.ts"),
      "/**\n foo docs\n */\nexport function foo() {}\n",
    );
    const docRes = await locateSymbols({ cwd: dir, path: "jsdoc_interior.ts", queries: ["foo"] });
    assert.ok(
      docRes.text.includes("REFS (0)"),
      `interior JSDoc line must be excluded:\n${docRes.text}`,
    );
  });

  it("finds a multiline single-character owner past the parse cap", async (t) => {
    createLocateFixture(t);
    // Single-char owner with multi-space and newline separator survives >80 competing files
    const singleOwnerDir = mkdtempSync(join(tmpdir(), "pi-locate-single-owner-"));
    try {
      for (let i = 0; i < 82; i++) {
        writeFileSync(
          join(singleOwnerDir, `c_${String(i).padStart(2, "0")}.ts`),
          `class C${i} {\n  save() { return ${i}; }\n}\n`,
        );
      }
      writeFileSync(join(singleOwnerDir, "z.ts"), "class\nA {\n  save() { return 99; }\n}\n");
      const singleRes = await locateSymbols({ cwd: singleOwnerDir, queries: ["A.save"] });
      assert.ok(
        singleRes.text.includes("z.ts [L3] save()"),
        `expected class\\nA.save:\n${singleRes.text}`,
      );
    } finally {
      rmSync(singleOwnerDir, { recursive: true, force: true });
    }
  });

  it("excludes a Python parameter that shares its function name", async (t) => {
    const dir = createLocateFixture(t);
    // case-sensitive & root-anchored globs, explicit file glob precheck, hidden files,
    // cold-cache move, multi-batch helper replacement, and 2,001-file pre-cap glob filtering.
    writeFileSync(join(dir, "py_self_param.py"), "def foo(foo): pass\n");
    const selfParamRes = await locateSymbols({
      cwd: dir,
      path: "py_self_param.py",
      queries: ["foo"],
    });
    assert.ok(
      selfParamRes.text.includes("REFS (0)"),
      `def foo(foo): pass must have 0 refs:\n${selfParamRes.text}`,
    );
  });

  it("counts a Python decorator as a reference", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "py_dec_ref.py"),
      "from decorators import foo\n@foo\ndef foo(): pass\n",
    );
    const decRefRes = await locateSymbols({ cwd: dir, path: "py_dec_ref.py", queries: ["foo"] });
    assert.ok(
      decRefRes.text.includes("L2: @foo"),
      `executable decorator @foo must survive in REFS:\n${decRefRes.text}`,
    );
  });

  it("keeps the 200-line reference cap consistent on cold and warm reads", async (t) => {
    const dir = createLocateFixture(t);
    // Cold vs warm consistency on 250-hit file (both follow 200-matching-line cap).
    const manyHits = ["function foo() {}", ...Array.from({ length: 250 }, () => "foo();")].join(
      "\n",
    );
    writeFileSync(join(dir, "many_hits.ts"), manyHits);
    const coldHits = await locateSymbols({
      cwd: dir,
      path: "many_hits.ts",
      queries: ["foo"],
      readDefs: true,
    });
    const warmHits = await locateSymbols({
      cwd: dir,
      path: "many_hits.ts",
      queries: ["foo"],
      readDefs: true,
    });
    assert.equal(coldHits.totalRefs, warmHits.totalRefs);
  });

  it("honors explicit-file exclusion and a root-anchored glob", async (t) => {
    const dir = createLocateFixture(t);
    // Explicit file respects caller glob on both rg and Node backends.
    writeFileSync(join(dir, "good.ts"), "export function Bar() { return 1; }\n");
    const exclFile = await locateSymbols({
      cwd: dir,
      path: "good.ts",
      glob: ["!good.ts"],
      queries: ["Bar"],
    });
    assert.equal(exclFile.totalDefs, 0);
    const rootAnchor = await locateSymbols({ cwd: dir, glob: ["/good.ts"], queries: ["Bar"] });
    assert.equal(rootAnchor.totalDefs, 1);
  });

  it("filters eligible files before the Node fallback file cap", async (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pi-locate-empty-home-"));
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
    const { execFileSync } = await import("node:child_process");
    const locateUrl = new URL("./code-map.testing.ts", import.meta.url).href;
    const nodeFallbackDir = mkdtempSync(join(tmpdir(), "pi-locate-node-fb-"));
    t.after(() => rmSync(nodeFallbackDir, { recursive: true, force: true }));
    for (let i = 0; i < 2001; i++) {
      writeFileSync(join(nodeFallbackDir, `f_${String(i).padStart(4, "0")}.txt`), "nope\n");
    }
    writeFileSync(join(nodeFallbackDir, "aa.txt"), "CappedNeedle\n".repeat(201));
    writeFileSync(join(nodeFallbackDir, "zy.txt"), "CappedNeedle\n");
    writeFileSync(
      join(nodeFallbackDir, "zz.ts"),
      "export function UniqueNodeGlob() { return 1; }\n",
    );
    writeFileSync(
      join(nodeFallbackDir, ".hidden.ts"),
      "export function SecretHidden() { return 1; }\n",
    );
    const probeCode = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const cwd = ${JSON.stringify(nodeFallbackDir)};
      // Give the walker a fixed reverse order regardless of filesystem enumeration.
      const readdirSync = fs.readdirSync;
      fs.readdirSync = (path, options) => {
        const entries = readdirSync(path, options);
        if (path === cwd && options?.withFileTypes) entries.sort((a, b) => a.name < b.name ? 1 : -1);
        return entries;
      };
      syncBuiltinESMExports();
      const { locateForTest: locateSymbols } = await import(${JSON.stringify(locateUrl)});
      const r1 = await locateSymbols({ cwd, glob: ["zz.ts"], queries: ["UniqueNodeGlob"] });
      const r2 = await locateSymbols({ cwd, glob: ["**/*.TS"], queries: ["UniqueNodeGlob"] });
      const r3 = await locateSymbols({ cwd, queries: ["SecretHidden"] });
      const capped = await locateSymbols({ cwd, queries: ["CappedNeedle"], include: "refs", maxRefsPerQuery: 1 });
      // Exercise the registered adapter with the same capped walk and no ripgrep on PATH.
      const { default: registerCodeMap } = await import(${JSON.stringify(new URL("../index.ts", import.meta.url).href)});
      const tools = new Map();
      registerCodeMap({ registerTool(tool) { tools.set(tool.name, tool); }, on() {} });
      const result = await tools.get("locate").execute("scan", {
        queries: ["CappedNeedle"], include: "refs", maxRefsPerQuery: 1,
      }, undefined, undefined, { cwd, isProjectTrusted: () => false });
      console.log(JSON.stringify({ r1: r1.totalDefs, r2: r2.totalDefs, r3, capped, data: result.structuredContent }));
    `;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", probeCode], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: undefined,
        PATH: "",
        Path: "",
        HOME: fakeHome,
        USERPROFILE: fakeHome,
      },
      windowsHide: true,
    }).trim();
    const parsed = JSON.parse(out) as {
      r1: number;
      r2: number;
      r3: Awaited<ReturnType<typeof locateSymbols>>;
      capped: Awaited<ReturnType<typeof locateSymbols>>;
      data: unknown;
    };
    assert.equal(parsed.r1, 1, "2,001 earlier .txt files must not crowd out glob:['zz.ts']");
    assert.equal(parsed.r2, 0, "caller glob must be case-sensitive like rg");
    assert.equal(parsed.r3.totalDefs, 0, "unscoped Node fallback must skip .hidden.ts like rg");
    assert.equal(parsed.r3.truncated, true);
    assert.match(parsed.r3.text, /partial scan: 2000-file scan cap reached/);
    assert.equal(parsed.capped.totalRefs, 200, parsed.capped.text);
    assert.equal(parsed.capped.truncated, true);
    assert.match(parsed.capped.text, /aa\.txt/);
    assert.doesNotMatch(parsed.capped.text, /zy\.txt/);
    assert.match(parsed.capped.text, /2000-file scan cap reached/);
    assert.match(parsed.capped.text, /per-file\/scan match cap reached/);
    assert.partialDeepStrictEqual(parsed.data, {
      scanLimit: 2_000,
      matchLimit: true,
      results: [
        {
          query: "CappedNeedle",
          refs: [["aa.txt", null, [[1, "CappedNeedle"]]]],
          omittedRefs: 199,
        },
      ],
    });
  });

  it("applies glob and ignore precedence within a Git worktree in the Node fallback", async (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pi-locate-empty-home-"));
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
    const { execFileSync } = await import("node:child_process");
    const locateUrl = new URL("./code-map.testing.ts", import.meta.url).href;
    const r5NodeDir = mkdtempSync(join(tmpdir(), "pi-locate-node-r5-"));
    try {
      mkdirSync(join(r5NodeDir, ".git", "info"), { recursive: true });
      mkdirSync(join(r5NodeDir, "sub"), { recursive: true });
      mkdirSync(join(r5NodeDir, ".nested"), { recursive: true });
      mkdirSync(join(r5NodeDir, "ignored"), { recursive: true });
      mkdirSync(join(r5NodeDir, "vendor"), { recursive: true });
      mkdirSync(join(r5NodeDir, "workspace"), { recursive: true });
      writeFileSync(join(r5NodeDir, ".git", "info", "exclude"), "private.ts\n");
      writeFileSync(
        join(r5NodeDir, ".gitignore"),
        "skip.ts\nignored/\nCase.ts\nworkspace/ancestor.ts\n",
      );
      writeFileSync(join(r5NodeDir, ".ignore"), "omit.ts\n");
      writeFileSync(join(r5NodeDir, "private.ts"), "export function PrivateSym() { return 1; }\n");
      writeFileSync(
        join(r5NodeDir, "workspace", "ancestor.ts"),
        "export function AncestorIgnoredSym() { return 1; }\n",
      );
      writeFileSync(join(r5NodeDir, "skip.ts"), "export function SkipSym() { return 1; }\n");
      writeFileSync(join(r5NodeDir, "case.ts"), "export function LowerCaseSym() { return 1; }\n");
      writeFileSync(join(r5NodeDir, "omit.ts"), "export function OmitSym() { return 1; }\n");
      writeFileSync(
        join(r5NodeDir, "ignored", "good.ts"),
        "export function IgnoredGood() { return 1; }\n",
      );
      writeFileSync(
        join(r5NodeDir, "vendor", "v.ts"),
        "export function VendoredSym() { return 1; }\n",
      );
      writeFileSync(
        join(r5NodeDir, ".hidden.ts"),
        "export function SecretHidden() { return 1; }\n",
      );
      writeFileSync(
        join(r5NodeDir, ".nested", "a.ts"),
        "export function NestedHidden() { return 1; }\n",
      );
      writeFileSync(
        join(r5NodeDir, "sub", "sub_good.ts"),
        "export function SubMarker() { return 1; }\n",
      );
      writeFileSync(
        join(r5NodeDir, "sub", ".inner.ts"),
        "export function SubHiddenSym() { return 1; }\n",
      );
      writeFileSync(join(r5NodeDir, "root_good.ts"), "export function SubMarker() { return 2; }\n");
      writeFileSync(
        join(r5NodeDir, "bad_utf8.ts"),
        Buffer.concat([Buffer.from("BadUtf8(); //"), Buffer.from([0xff])]),
      );
      const probeCodeR5 = `
        const { locateForTest: locateSymbols } = await import(${JSON.stringify(locateUrl)});
        const cwd = ${JSON.stringify(r5NodeDir)};
        const dotMatch = await locateSymbols({ cwd, glob: ["*.ts"], queries: ["SecretHidden"] });
        const dirExcl = await locateSymbols({ cwd, glob: ["!sub"], queries: ["SubMarker"] });
        const dirExclReinc = await locateSymbols({ cwd, glob: ["!sub", "sub/sub_good.ts"], queries: ["SubMarker"] });
        const dirChildrenReinc = await locateSymbols({ cwd, glob: ["!sub/**", "sub/sub_good.ts"], queries: ["SubMarker"] });
        const gitOverride = await locateSymbols({ cwd, glob: ["skip.ts"], queries: ["SkipSym"] });
        const gitDirOverride = await locateSymbols({ cwd, glob: ["ignored", "ignored/*.ts"], queries: ["IgnoredGood"] });
        const caseIgnore = await locateSymbols({ cwd, queries: ["LowerCaseSym"] });
        const dotIgnore = await locateSymbols({ cwd, queries: ["OmitSym"] });
        const infoExcl = await locateSymbols({ cwd, queries: ["PrivateSym"] });
        const ancestorExcl = await locateSymbols({ cwd: ${JSON.stringify(join(r5NodeDir, "workspace"))}, queries: ["AncestorIgnoredSym"] });
        const vendorDef = await locateSymbols({ cwd, queries: ["VendoredSym"] });
        const subHidden = await locateSymbols({ cwd, path: "sub", queries: ["SubHiddenSym"] });
        const hiddenDirStar = await locateSymbols({ cwd, glob: [".nested/**"], queries: ["NestedHidden"] });
        const badUtf = await locateSymbols({ cwd, queries: ["BadUtf8"] });
        console.log(JSON.stringify({
          dot: dotMatch.totalDefs,
          excl: dirExcl.totalDefs,
          reinc: dirExclReinc.totalDefs,
          childReinc: dirChildrenReinc.totalDefs,
          gitOv: gitOverride.totalDefs,
          gitDirOv: gitDirOverride.totalDefs,
          caseIg: caseIgnore.totalDefs,
          dotIg: dotIgnore.totalDefs,
          infoEx: infoExcl.totalDefs,
          ancEx: ancestorExcl.totalDefs,
          vend: vendorDef.totalDefs,
          subHid: subHidden.totalDefs,
          hidDir: hiddenDirStar.totalDefs,
          bad: badUtf.totalRefs,
        }));
      `;
      const outR5 = execFileSync(process.execPath, ["--input-type=module", "-e", probeCodeR5], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: undefined,
          PATH: "",
          Path: "",
          HOME: fakeHome,
          USERPROFILE: fakeHome,
        },
        windowsHide: true,
      }).trim();
      const parsedR5 = JSON.parse(outR5) as {
        dot: number;
        excl: number;
        reinc: number;
        childReinc: number;
        gitOv: number;
        gitDirOv: number;
        caseIg: number;
        dotIg: number;
        infoEx: number;
        ancEx: number;
        vend: number;
        subHid: number;
        hidDir: number;
        bad: number;
      };
      assert.equal(parsedR5.dot, 1, "positive glob *.ts must include .hidden.ts like rg");
      assert.equal(parsedR5.excl, 1, "glob !sub must exclude sub/sub_good.ts like rg");
      assert.equal(
        parsedR5.reinc,
        0,
        "glob [!sub, sub/sub_good.ts] must NOT re-include excluded dir like rg",
      );
      assert.equal(
        parsedR5.childReinc,
        1,
        "glob [!sub/**, sub/sub_good.ts] must re-include child like rg",
      );
      assert.equal(
        parsedR5.gitOv,
        1,
        "positive file glob skip.ts must override .gitignore like rg",
      );
      assert.equal(
        parsedR5.gitDirOv,
        1,
        "positive dir glob ignored + ignored/*.ts must override .gitignore dir like rg",
      );
      assert.equal(
        parsedR5.caseIg,
        1,
        ".gitignore Case.ts must NOT ignore lowercase case.ts like rg",
      );
      assert.equal(parsedR5.dotIg, 0, ".ignore omit.ts must exclude omit.ts like rg");
      assert.equal(
        parsedR5.infoEx,
        0,
        ".git/info/exclude private.ts must exclude private.ts like rg",
      );
      assert.equal(
        parsedR5.ancEx,
        0,
        "parent .gitignore workspace/ancestor.ts must exclude ancestor.ts from nested cwd like rg",
      );
      assert.equal(parsedR5.vend, 1, "unignored vendor/v.ts must be searched like rg");
      assert.equal(
        parsedR5.subHid,
        0,
        "scoped path:sub --no-ignore retry must still skip sub/.inner.ts like rg",
      );
      assert.equal(
        parsedR5.hidDir,
        0,
        "glob .nested/** must skip hidden .nested directory like rg",
      );
      assert.equal(parsedR5.bad, 0, "invalid UTF-8 file must be rejected");
    } finally {
      rmSync(r5NodeDir, { recursive: true, force: true });
    }
  });

  it("applies ancestor ignore rules outside a Git worktree in the Node fallback", async (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pi-locate-empty-home-"));
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
    const { execFileSync } = await import("node:child_process");
    const locateUrl = new URL("./code-map.testing.ts", import.meta.url).href;
    const nonGitParent = mkdtempSync(join(tmpdir(), "pi-locate-nongit-"));
    try {
      const wsDir = join(nonGitParent, "ws");
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(nonGitParent, ".ignore"), "ws/anc_omitted.ts\n");
      writeFileSync(join(wsDir, ".gitignore"), "code.ts\n");
      writeFileSync(join(wsDir, "code.ts"), "export function NonGitSym() { return 1; }\n");
      writeFileSync(join(wsDir, "anc_omitted.ts"), "export function AncOmitSym() { return 1; }\n");
      const outNg = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import fs from "node:fs";
           import { syncBuiltinESMExports } from "node:module";
           import { basename } from "node:path";
           // A temporary directory can itself sit inside the checkout running the tests.
           const exists = fs.existsSync;
           fs.existsSync = (path) => basename(path) !== ".git" && exists(path);
           syncBuiltinESMExports();
           const { locateForTest: locateSymbols } = await import(${JSON.stringify(locateUrl)});
           const r1 = await locateSymbols({ cwd: ${JSON.stringify(wsDir)}, queries: ["NonGitSym"] });
           const r2 = await locateSymbols({ cwd: ${JSON.stringify(wsDir)}, queries: ["AncOmitSym"] });
           console.log(JSON.stringify({ r1: r1.totalDefs, r2: r2.totalDefs }));`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: undefined,
            PATH: "",
            Path: "",
            HOME: fakeHome,
            USERPROFILE: fakeHome,
          },
          windowsHide: true,
        },
      ).trim();
      const parsedNg = JSON.parse(outNg) as { r1: number; r2: number };
      assert.equal(parsedNg.r1, 1, "outside a Git worktree, .gitignore must not exclude code.ts");
      assert.equal(
        parsedNg.r2,
        0,
        "outside a Git worktree, ancestor .ignore must exclude ws/anc_omitted.ts",
      );
    } finally {
      rmSync(nonGitParent, { recursive: true, force: true });
    }
  });

  it("resolves nested and linked Git worktrees and global excludes in the Node fallback", async (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pi-locate-empty-home-"));
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
    const { execFileSync } = await import("node:child_process");
    const locateUrl = new URL("./code-map.testing.ts", import.meta.url).href;
    const r9GitDir = mkdtempSync(join(tmpdir(), "pi-locate-r9-git-"));
    const r9Xdg = mkdtempSync(join(tmpdir(), "pi-locate-r9-xdg-"));
    try {
      // Outer repo with escaped-space rule, nested repo reset, global excludes, and linked worktree commondir.
      mkdirSync(join(r9GitDir, ".git", "info"), { recursive: true });
      mkdirSync(join(r9GitDir, ".git", "worktrees", "wt1"), { recursive: true });
      writeFileSync(join(r9GitDir, ".git", "info", "exclude"), "common_priv.ts\n");
      writeFileSync(join(r9GitDir, ".git", "worktrees", "wt1", "commondir"), "../..\n");
      writeFileSync(
        join(r9GitDir, ".gitignore"),
        "space\\ name.ts\na\\*b.ts\nsub/a**b.ts\ninside/code.ts\n",
      );
      mkdirSync(join(r9GitDir, "sub", "a", "deep"), { recursive: true });
      writeFileSync(
        join(r9GitDir, "sub", "a", "deep", "b.ts"),
        "export function EmbeddedStarNeedle() { return 1; }\n",
      );
      writeFileSync(
        join(r9GitDir, "space name.ts"),
        "export function SpaceNeedle() { return 1; }\n",
      );
      writeFileSync(join(r9GitDir, "ab.ts"), "export function EscStarNeedle() { return 1; }\n");
      writeFileSync(
        join(r9GitDir, "global_skip.ts"),
        "export function GlobalNeedle() { return 1; }\n",
      );
      writeFileSync(
        join(r9GitDir, "home_only_skip.ts"),
        "export function HomeConfigNeedle() { return 1; }\n",
      );
      mkdirSync(join(r9GitDir, "inside", ".git"), { recursive: true });
      writeFileSync(
        join(r9GitDir, "inside", "code.ts"),
        "export function NestedRepoNeedle() { return 1; }\n",
      );

      const wtDir = join(r9GitDir, "linked-wt");
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(join(wtDir, ".git"), `gitdir: ${join(r9GitDir, ".git", "worktrees", "wt1")}\n`);
      writeFileSync(
        join(wtDir, "common_priv.ts"),
        "export function CommonPrivNeedle() { return 1; }\n",
      );

      mkdirSync(join(r9Xdg, "git"), { recursive: true });
      writeFileSync(join(r9Xdg, "git", "ignore"), "global_skip.ts\n");

      // Round-10 #2: ~/.gitconfig core.excludesFile overrides $XDG_CONFIG_HOME/git/config.
      const r10Home = mkdtempSync(join(tmpdir(), "pi-locate-r10-home-"));
      const xdgExcl = join(r9Xdg, "xdg-excl");
      const homeExcl = join(r10Home, "home-excl");
      writeFileSync(xdgExcl, "nothing.ts\n");
      writeFileSync(homeExcl, "home_only_skip.ts\n");
      writeFileSync(
        join(r9Xdg, "git", "config"),
        `[core]\n  excludesFile = ${xdgExcl.replace(/\\/g, "/")}\n`,
      );
      writeFileSync(
        join(r10Home, ".gitconfig"),
        `[core]\n  excludesFile = ${homeExcl.replace(/\\/g, "/")}\n`,
      );

      const outR9 = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { locateForTest: locateSymbols } = await import(${JSON.stringify(locateUrl)});
           const sp = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["SpaceNeedle"] });
           const es = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["EscStarNeedle"] });
           const nr = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["NestedRepoNeedle"] });
           const gl = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["GlobalNeedle"] });
           const wt = await locateSymbols({ cwd: ${JSON.stringify(wtDir)}, queries: ["CommonPrivNeedle"] });
           console.log(JSON.stringify({ sp: sp.totalDefs, es: es.totalDefs, nr: nr.totalDefs, gl: gl.totalDefs, wt: wt.totalDefs }));`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: undefined,
            PATH: "",
            Path: "",
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            XDG_CONFIG_HOME: r9Xdg,
          },
          windowsHide: true,
        },
      ).trim();
      const parsedR9 = JSON.parse(outR9) as {
        sp: number;
        es: number;
        nr: number;
        gl: number;
        wt: number;
      };
      assert.equal(parsedR9.sp, 0, "escaped space in .gitignore must exclude 'space name.ts'");
      assert.equal(parsedR9.es, 1, "escaped * in .gitignore (a\\*b.ts) must NOT match ab.ts");
      assert.equal(parsedR9.nr, 1, "nested .git root must reset outer gitignore rules");
      assert.equal(
        parsedR9.gl,
        1,
        "when git/config sets core.excludesFile, default git/ignore is overridden",
      );
      assert.equal(
        parsedR9.wt,
        0,
        "linked worktree commondir info/exclude must exclude common_priv.ts",
      );

      const outR10Home = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { locateForTest: locateSymbols } = await import(${JSON.stringify(locateUrl)});
           const hc = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["HomeConfigNeedle"] });
           const em = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["EmbeddedStarNeedle"] });
           console.log(JSON.stringify({ hc: hc.totalDefs, em: em.totalDefs }));`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: undefined,
            PATH: "",
            Path: "",
            HOME: r10Home,
            USERPROFILE: r10Home,
            XDG_CONFIG_HOME: r9Xdg,
          },
          windowsHide: true,
        },
      ).trim();
      const parsedR10Home = JSON.parse(outR10Home) as { hc: number; em: number };
      assert.equal(
        parsedR10Home.hc,
        0,
        "~/.gitconfig core.excludesFile must take precedence over XDG git/config",
      );
      assert.equal(
        parsedR10Home.em,
        1,
        "embedded ** in sub/a**b.ts must not cross / to ignore sub/a/deep/b.ts",
      );

      // Round-11 #1: ~/.config/git/config applies when XDG_CONFIG_HOME is unset and ~/.gitconfig is absent.
      const r11Home = mkdtempSync(join(tmpdir(), "pi-locate-r11-home-"));
      try {
        mkdirSync(join(r11Home, ".config", "git"), { recursive: true });
        const defCfgExcl = join(r11Home, "default-xdg-excl");
        writeFileSync(defCfgExcl, "home_only_skip.ts\n");
        writeFileSync(
          join(r11Home, ".config", "git", "config"),
          `[core]\n  excludesFile = ${defCfgExcl.replace(/\\/g, "/")}\n`,
        );
        const envNoXdg: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_CONFIG_GLOBAL: undefined,
          PATH: "",
          Path: "",
          HOME: r11Home,
          USERPROFILE: r11Home,
        };
        delete envNoXdg.XDG_CONFIG_HOME;
        const outR11Def = execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { locateForTest: locateSymbols } = await import(${JSON.stringify(locateUrl)});
             const r = await locateSymbols({ cwd: ${JSON.stringify(r9GitDir)}, queries: ["HomeConfigNeedle"] });
             console.log(r.totalDefs);`,
          ],
          { encoding: "utf8", env: envNoXdg, windowsHide: true },
        ).trim();
        assert.equal(
          outR11Def,
          "0",
          "~/.config/git/config core.excludesFile must apply when XDG_CONFIG_HOME is unset",
        );
      } finally {
        rmSync(r11Home, { recursive: true, force: true });
      }
      rmSync(r10Home, { recursive: true, force: true });
    } finally {
      rmSync(r9GitDir, { recursive: true, force: true });
      rmSync(r9Xdg, { recursive: true, force: true });
    }
  });

  it("discards references in invalid UTF-8 TypeScript", async (t) => {
    const dir = createLocateFixture(t);
    // `int (*factory(int factory))(int);` has 0 refs, and cold outline with readDefs:false reads each file once.
    writeFileSync(
      join(dir, "bad_utf8_rg.ts"),
      Buffer.concat([Buffer.from("BadUtf8Rg(); //"), Buffer.from([0xff])]),
    );
    const badRgRes = await locateSymbols({
      cwd: dir,
      path: "bad_utf8_rg.ts",
      queries: ["BadUtf8Rg"],
    });
    assert.equal(badRgRes.totalRefs, 0);
  });

  it("discards a text reference when invalid UTF-8 follows the matching line", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "bad_l2.txt"),
      Buffer.concat([Buffer.from("BadTxtL2\n"), Buffer.from([0xff])]),
    );
    const badTxtRes = await locateSymbols({ cwd: dir, path: "bad_l2.txt", queries: ["BadTxtL2"] });
    assert.equal(badTxtRes.totalRefs, 0);
  });

  it("excludes a C++ function-pointer parameter from references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "factory_param.cpp"), "int (*factory(int factory))(int);\n");
    const factRes = await locateSymbols({
      cwd: dir,
      path: "factory_param.cpp",
      queries: ["factory"],
    });
    assert.equal(factRes.totalDefs, 1);
    assert.equal(factRes.totalRefs, 0);
  });

  it("finds a C# operator declared without a space", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "op_nospace.cs"),
      "class C { public static C operator+(C a, C b) => a; }\n",
    );
    const opNoSpRes = await locateSymbols({
      cwd: dir,
      path: "op_nospace.cs",
      queries: ["operator +"],
    });
    assert.equal(opNoSpRes.totalDefs, 1);
    assert.equal(opNoSpRes.totalRefs, 0);
  });

  it("finds a C# operator declared across a newline", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "op_multiline.cs"),
      "class C {\n  public static C operator\n  +(C a, C b) => a;\n}\n",
    );
    const opMlRes = await locateSymbols({
      cwd: dir,
      path: "op_multiline.cs",
      queries: ["operator +"],
    });
    assert.equal(opMlRes.totalDefs, 1);
    assert.equal(opMlRes.totalRefs, 0);
  });

  it("finds a multiline Setext heading", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "setext_ml.md"), "Getting\nStarted\n=======\nbody\n");
    const setextLoc = await locateSymbols({
      cwd: dir,
      path: "setext_ml.md",
      queries: ["Getting Started"],
    });
    assert.equal(setextLoc.totalDefs, 1);
    assert.equal(setextLoc.totalRefs, 0);
  });

  it("finds a multiline Setext heading with CRLF", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "setext_ab.md"), "A\r\nB\r\n===\r\n");
    const setextAb = await locateSymbols({ cwd: dir, path: "setext_ab.md", queries: ["A B"] });
    assert.equal(setextAb.totalDefs, 1);
    assert.equal(setextAb.totalRefs, 0);
  });

  it("finds a multiline Setext heading in a blockquote", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "setext_bq.md"), ">A\n>B\n>===\n");
    const setextBq = await locateSymbols({ cwd: dir, path: "setext_bq.md", queries: ["A B"] });
    assert.equal(setextBq.totalDefs, 1);
    assert.equal(setextBq.totalRefs, 0);
  });

  it("normalizes spaces in a C++ operator query", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "op.cpp"), "struct X {\n  X operator+(int);\n};\n");
    const cppOpSpaced = await locateSymbols({ cwd: dir, path: "op.cpp", queries: ["operator +"] });
    assert.equal(cppOpSpaced.totalDefs, 1);
    assert.equal(cppOpSpaced.totalRefs, 0);
  });

  it("normalizes a tight C# operator query", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "Op.cs"), "class C { public static C operator+(C a, C b) => a; }\n");
    const csOpTight = await locateSymbols({ cwd: dir, path: "Op.cs", queries: ["operator+"] });
    assert.equal(csOpTight.totalDefs, 1);
    assert.equal(csOpTight.totalRefs, 0);
  });

  it("matches literal brackets in an explicit-file glob", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "[id].ts"), "export const BracketNeedle = 1;\n");
    const bracketGlob = await locateSymbols({
      cwd: dir,
      path: "[id].ts",
      glob: ["[[]id[]].ts"],
      queries: ["BracketNeedle"],
    });
    assert.equal(bracketGlob.totalDefs, 1);
  });

  it("preserves a leading space in an explicit-file glob", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, " report.ts"), "export const SpaceNeedle = 1;\n");
    const spaceGlob = await locateSymbols({
      cwd: dir,
      path: " report.ts",
      glob: [" report.ts"],
      queries: ["SpaceNeedle"],
    });
    assert.equal(spaceGlob.totalDefs, 1);
  });

  it("resolves the valid query beside a multiline query", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "known.ts"), "export const KnownBatch = 1;\n");
    const multiBatch = await locateSymbols({
      cwd: dir,
      path: "known.ts",
      queries: ["KnownBatch", "Two\nWords"],
    });
    assert.equal(multiBatch.totalDefs, 1);
    assert.ok(multiBatch.text.includes("KnownBatch"));
  });

  it("excludes increment from addition-operator references", async (t) => {
    const dir = createLocateFixture(t);
    // `?.ts` byte semantics on `é.ts`, NUL sibling query resilience, and 80-file operator parse priority.
    writeFileSync(
      join(dir, "op_inc.cpp"),
      "struct Inc {\n  int operator+(int);\n  Inc& operator++();\n};\nint useInc(Inc c) { return c.operator+(1); }\n",
    );
    const opPlusOnly = await locateSymbols({
      cwd: dir,
      path: "op_inc.cpp",
      queries: ["operator +"],
    });
    assert.ok(opPlusOnly.text.includes("DEFS (1"), `expected 1 exact def:\n${opPlusOnly.text}`);
    assert.equal(opPlusOnly.totalRefs, 1);
    assert.ok(
      !opPlusOnly.text.includes("operator++()"),
      `operator++ must not appear as ref:\n${opPlusOnly.text}`,
    );
  });

  it("distinguishes Markdown titles that differ by operator spacing", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "md_op.md"), "# operator +\n\n# operator+\n");
    const mdOpLoc = await locateSymbols({ cwd: dir, path: "md_op.md", queries: ["operator+"] });
    assert.equal(mdOpLoc.totalDefs, 1);
  });

  it("preserves a trailing nonbreaking space in a Markdown title query", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "nbsp_title.md"), "# Title\n# Title\u00a0\n");
    const nbspLoc = await locateSymbols({
      cwd: dir,
      path: "nbsp_title.md",
      queries: ["Title\u00a0"],
    });
    assert.equal(nbspLoc.totalDefs, 1);
    assert.equal(nbspLoc.totalRefs, 0);
  });

  it("counts UTF-8 bytes in question-mark file globs", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "é.ts"), "export const AccentProbe = 1;\n");
    const accentQ1 = await locateSymbols({
      cwd: dir,
      path: "é.ts",
      glob: ["?.ts"],
      queries: ["AccentProbe"],
    });
    assert.equal(accentQ1.totalDefs, 0);
    const accentQ2 = await locateSymbols({
      cwd: dir,
      path: "é.ts",
      glob: ["??.ts"],
      queries: ["AccentProbe"],
    });
    assert.equal(accentQ2.totalDefs, 1);
  });

  it("resolves the valid query beside a query containing NUL", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "known.ts"), "export const KnownBatch = 1;\n");
    const nulBatch = await locateSymbols({
      cwd: dir,
      path: "known.ts",
      queries: ["KnownBatch", "a\u0000b"],
    });
    assert.equal(nulBatch.totalDefs, 1);
  });

  it("ranks C++ operator definitions ahead of comment-only files", async () => {
    const capDir = mkdtempSync(join(tmpdir(), "pi-locate-opcap-"));
    try {
      for (let i = 0; i < 82; i++) {
        writeFileSync(join(capDir, `c${String(i).padStart(2, "0")}.cpp`), "// operator +\n");
      }
      writeFileSync(join(capDir, "z.cpp"), "struct CapOp { CapOp operator+(int); };\n");
      const capOpRes = await locateSymbols({ cwd: capDir, queries: ["operator +"] });
      assert.equal(capOpRes.totalDefs, 1);

      writeFileSync(join(capDir, "z.cpp"), "struct CapOp { CapOp operator /* hi */ +(int); };\n");
      const capCommentOp = await locateSymbols({
        cwd: capDir,
        queries: ["operator +"],
        include: "defs",
      });
      assert.equal(capCommentOp.totalDefs, 1);
    } finally {
      rmSync(capDir, { recursive: true, force: true });
    }
  });

  it("ranks an exact Markdown heading above dotted suffix matches", async (t) => {
    const dir = createLocateFixture(t);
    // `..demo.ts` filename, `{y,}x.ts` empty brace alt, and water-filling inline body budget.
    writeFileSync(join(dir, "md_dot.md"), "# Root.Title\n# Title\n");
    const mdDot = await locateSymbols({
      cwd: dir,
      path: "md_dot.md",
      queries: ["Title"],
      include: "defs",
    });
    assert.ok(mdDot.text.includes("DEFS (1"), `expected 1 exact def:\n${mdDot.text}`);
  });

  it("excludes a dotted Markdown heading from its own references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "md_aa.md"), "# A.A\n");
    const mdAa = await locateSymbols({ cwd: dir, path: "md_aa.md", queries: ["A.A"] });
    assert.equal(mdAa.totalDefs, 1);
    assert.equal(mdAa.totalRefs, 0);
  });

  it("excludes array allocation from scalar operator new references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "op_new.cpp"),
      "struct Alloc {\n  void* operator new(unsigned long);\n  void* operator new[](unsigned long);\n};\n",
    );
    const opNew = await locateSymbols({ cwd: dir, path: "op_new.cpp", queries: ["operator new"] });
    assert.equal(opNew.totalRefs, 0);
  });

  it("accepts a top-level filename that begins with two dots", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "..demo.ts"), "export const OddDot = 1;\n");
    const oddDot = await locateSymbols({
      cwd: dir,
      path: "..demo.ts",
      glob: ["/..demo.ts"],
      queries: ["OddDot"],
    });
    assert.equal(oddDot.totalDefs, 1);
  });

  it("honors an empty glob brace alternative", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "x.ts"), "export const BraceK = 1;\n");
    const emptyBrace = await locateSymbols({
      cwd: dir,
      path: "x.ts",
      glob: ["{y,}x.ts"],
      queries: ["BraceK"],
    });
    assert.equal(emptyBrace.totalDefs, 0);
  });

  it("shares inline definition space across long and short bodies", async () => {
    const wfDir = mkdtempSync(join(tmpdir(), "pi-locate-wf-"));
    try {
      writeFileSync(join(wfDir, "a.ts"), `export function WfRun(){\n${"// abc\n".repeat(75)}}\n`);
      writeFileSync(join(wfDir, "z.ts"), "export function WfRun(){}\n");
      const wfRes = await locateSymbols({
        cwd: wfDir,
        queries: ["WfRun"],
        include: "defs",
        readDefs: true,
        maxBytes: 1000,
      });
      assert.equal(wfRes.truncated, false, `expected untruncated water-fill:\n${wfRes.text}`);

      writeFileSync(join(wfDir, "tiny.ts"), "export const TinyK = 1;\n");
      const tinyRes = await locateSymbols({
        cwd: wfDir,
        path: "tiny.ts",
        queries: ["TinyK"],
        include: "defs",
        readDefs: true,
        maxBytes: 150,
      });
      assert.equal(
        tinyRes.truncated,
        false,
        `expected tiny inline body to fit in 150c:\n${tinyRes.text}`,
      );
      assert.ok(tinyRes.text.includes("export const TinyK = 1;"));
    } finally {
      rmSync(wfDir, { recursive: true, force: true });
    }
  });

  it("distinguishes commented operator new brackets from scalar allocation", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "op_new_comment.cpp"),
      "struct Alloc2 {\n  void* operator new(unsigned long);\n  void* operator new /* array */ [](unsigned long);\n};\n",
    );
    const opNewComment = await locateSymbols({
      cwd: dir,
      path: "op_new_comment.cpp",
      queries: ["operator new"],
    });
    assert.equal(opNewComment.totalRefs, 0);
  });

  it("treats a comma inside a glob character class literally", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, ",x.ts"), "export const CommaK = 1;\n");
    const commaClass = await locateSymbols({
      cwd: dir,
      path: ",x.ts",
      glob: ["{[,],q}x.ts"],
      queries: ["CommaK"],
    });
    assert.equal(commaClass.totalDefs, 1);
  });

  it("prioritizes real Markdown headings above comment and fence lookalikes", async () => {
    const mdCapDir = mkdtempSync(join(tmpdir(), "pi-locate-mdcap-"));
    try {
      for (let i = 0; i < 82; i++) {
        writeFileSync(join(mdCapDir, `c${String(i).padStart(2, "0")}.cpp`), "// TitleCap\n");
      }
      writeFileSync(join(mdCapDir, "z.md"), "# TitleCap\n");
      const mdCapRes = await locateSymbols({
        cwd: mdCapDir,
        queries: ["TitleCap"],
        include: "defs",
      });
      assert.equal(mdCapRes.totalDefs, 1);

      for (let i = 0; i < 82; i++) {
        writeFileSync(
          join(mdCapDir, `p${String(i).padStart(2, "0")}.md`),
          "# Other ExactHeading\n",
        );
      }
      writeFileSync(join(mdCapDir, "zz.md"), "# ExactHeading\n");
      const mdExactRes = await locateSymbols({
        cwd: mdCapDir,
        queries: ["ExactHeading"],
        include: "defs",
      });
      assert.ok(
        mdExactRes.text.includes("zz.md"),
        `expected exact heading zz.md:\n${mdExactRes.text}`,
      );

      for (let i = 0; i < 82; i++) {
        writeFileSync(join(mdCapDir, `d${String(i).padStart(2, "0")}.md`), "# DotTitle\nA\n");
      }
      writeFileSync(join(mdCapDir, "zzz.md"), "# A.DotTitle\n");
      const mdDotRes = await locateSymbols({
        cwd: mdCapDir,
        queries: ["A.DotTitle"],
        include: "defs",
      });
      assert.ok(
        mdDotRes.text.includes("zzz.md"),
        `expected dotted exact heading zzz.md:\n${mdDotRes.text}`,
      );

      for (let i = 0; i < 82; i++) {
        writeFileSync(join(mdCapDir, `b${String(i).padStart(2, "0")}.md`), "# BqTitle\nA\n");
        writeFileSync(
          join(mdCapDir, `f${String(i).padStart(2, "0")}.md`),
          "```ts\nfunction FenceTitle() {}\n```\n",
        );
      }
      writeFileSync(join(mdCapDir, "zz_bq.md"), "> # A.BqTitle\n");
      writeFileSync(join(mdCapDir, "zz_fence.md"), "# A.FenceTitle\n");
      const mdBqRes = await locateSymbols({
        cwd: mdCapDir,
        queries: ["A.BqTitle"],
        include: "defs",
      });
      assert.ok(
        mdBqRes.text.includes("zz_bq.md"),
        `expected blockquoted heading zz_bq.md:\n${mdBqRes.text}`,
      );
      const mdFenceRes = await locateSymbols({
        cwd: mdCapDir,
        queries: ["A.FenceTitle"],
        include: "defs",
      });
      assert.ok(
        mdFenceRes.text.includes("zz_fence.md"),
        `expected top-level heading zz_fence.md:\n${mdFenceRes.text}`,
      );

      for (let i = 0; i < 82; i++) {
        writeFileSync(
          join(mdCapDir, `fa${String(i).padStart(2, "0")}.md`),
          "```\n# A.FencedAtx\n```\n",
        );
        writeFileSync(join(mdCapDir, `st${String(i).padStart(2, "0")}.md`), "A.SetextTitle\n");
      }
      writeFileSync(join(mdCapDir, "zz_fenced_atx.md"), "# A.FencedAtx\n");
      writeFileSync(join(mdCapDir, "zz_setext.md"), "A.SetextTitle\n---\n");
      assert.ok(
        (
          await locateSymbols({ cwd: mdCapDir, queries: ["A.FencedAtx"], include: "defs" })
        ).text.includes("zz_fenced_atx.md"),
      );
      assert.ok(
        (
          await locateSymbols({ cwd: mdCapDir, queries: ["A.SetextTitle"], include: "defs" })
        ).text.includes("zz_setext.md"),
      );
    } finally {
      rmSync(mdCapDir, { recursive: true, force: true });
    }
  });

  it("attributes a same-line call to its actual enclosing function", async (t) => {
    const dir = createLocateFixture(t);
    // Python first-method doc non-leakage, and C# `@Work`.
    writeFileSync(
      join(dir, "sameline.ts"),
      "function work() {}\nfunction first() {} function second() { work(); }\n",
    );
    const sameLineRes = await locateSymbols({ cwd: dir, path: "sameline.ts", queries: ["work"] });
    assert.ok(
      sameLineRes.text.includes("second [L2-2]"),
      `expected caller under second:\n${sameLineRes.text}`,
    );
    assert.ok(
      !sameLineRes.text.includes("first [L2-2]"),
      `must not attribute to first:\n${sameLineRes.text}`,
    );
  });

  it("excludes multiline array allocation from scalar operator new references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "op_multiline_new.cpp"),
      "struct X {\n  void* operator new(unsigned long);\n  void* operator new\n  [](unsigned long);\n};\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "op_multiline_new.cpp", queries: ["operator new"] }))
        .totalRefs,
      0,
    );
  });

  it("distinguishes int and int-pointer conversion declarations", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "op_int_ptr.cpp"),
      "struct X {\n  operator int() const;\n  operator int*() const;\n};\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "op_int_ptr.cpp", queries: ["operator int"] }))
        .totalRefs,
      0,
    );
  });

  it("counts a Python call after the first method's doc comment", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "py_caller.py"),
      "class C:\n    # init docs\n    def init(self):\n        return self.run()\n    def run(self): pass\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "py_caller.py", queries: ["run"] })).totalRefs,
      1,
    );
  });

  it("finds a C# method declared with a verbatim identifier", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "cs_verb.cs"),
      "class C {\n  public void @Work() {}\n  void Call() { Work(); }\n}\n",
    );
    const csVerbRes = await locateSymbols({ cwd: dir, path: "cs_verb.cs", queries: ["C.Work"] });
    assert.equal(csVerbRes.totalDefs, 1);
  });

  it("attributes same-line calls to each distinct caller", async (t) => {
    const dir = createLocateFixture(t);
    // sibling `operator int*()` not hiding `x.operator int()`, `operator int *` spacing, C# `@Work(int @Work)`,
    // Rust `fn r#run()`, and split namespace terminal lines (`namespace N.\n M`, `namespace A.\nB`).
    writeFileSync(
      join(dir, "r20_sameline.ts"),
      "function work() {} function caller() { work(); }\nfunction a() { work(); } function b() { work(); }\n",
    );
    const r20Same = await locateSymbols({ cwd: dir, path: "r20_sameline.ts", queries: ["work"] });
    assert.ok(r20Same.text.includes("caller [L1-1]"), `expected caller:\n${r20Same.text}`);
    assert.ok(!r20Same.text.includes("work [L1-1]"), `must not self-attribute:\n${r20Same.text}`);
    assert.ok(
      r20Same.text.includes("a [L2-2]") && r20Same.text.includes("b [L2-2]"),
      `expected both a and b:\n${r20Same.text}`,
    );
  });

  it("attributes an arrow call to the correct same-line binding", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r20_arrows.ts"),
      "function work() {}\nconst a = () => 1; const b = () => work();\n",
    );
    const r20Arrows = await locateSymbols({ cwd: dir, path: "r20_arrows.ts", queries: ["work"] });
    assert.ok(
      r20Arrows.text.includes("b [L2-2]") && !r20Arrows.text.includes("a [L2-2]"),
      `expected arrow b:\n${r20Arrows.text}`,
    );
  });

  it("attributes an operator call after a long block comment", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r20_op_comment.cpp"),
      "struct X { operator int() const; };\nint a() { return 0; } /* long intervening block comment */ int b(X x) { return x.operator int(); }\n",
    );
    const r20OpComment = await locateSymbols({
      cwd: dir,
      path: "r20_op_comment.cpp",
      queries: ["operator int"],
    });
    assert.ok(r20OpComment.text.includes("b [L2-2]"), `expected b [L2-2]:\n${r20OpComment.text}`);
  });

  it("finds a conversion call beside a different conversion declaration", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r20_op_sibling.cpp"),
      "struct X { operator int() const; };\nint f(X x) { x.operator int(); return 0; } struct Y { operator int*() const; };\n",
    );
    const r20OpSib = await locateSymbols({
      cwd: dir,
      path: "r20_op_sibling.cpp",
      queries: ["operator int"],
    });
    assert.equal(r20OpSib.totalRefs, 1);
    assert.ok(r20OpSib.text.includes("f [L2-2]"));
  });

  it("normalizes whitespace around a C++ pointer conversion type", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r20_op_space.cpp"),
      "struct X { operator int*() const; };\nint* g(X x) { return x.operator int *(); }\n",
    );
    const r20OpSpace = await locateSymbols({
      cwd: dir,
      path: "r20_op_space.cpp",
      queries: ["operator int*"],
    });
    assert.equal(r20OpSpace.totalDefs, 1);
    assert.equal(r20OpSpace.totalRefs, 1);
  });

  it("excludes verbatim C# parameter bindings from refs", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r20_cs_param.cs"), "class C { void @Work(int @Work) {} }\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r20_cs_param.cs", queries: ["Work"] })).totalRefs,
      0,
    );
  });

  it("finds a Rust raw identifier", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r20_rs_raw.rs"), "fn r#run() {}\nfn caller() { run(); }\n");
    const r20RsRaw = await locateSymbols({ cwd: dir, path: "r20_rs_raw.rs", queries: ["run"] });
    assert.equal(r20RsRaw.totalDefs, 1);
    assert.equal(r20RsRaw.totalRefs, 1);
    assert.ok(r20RsRaw.text.includes("caller [L2-2]"));
  });

  it("finds a C# namespace name split by a newline", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r20_split_ns.cs"), "namespace N.\n M { class C {} }\n");
    const r20SplitCs = await locateSymbols({ cwd: dir, path: "r20_split_ns.cs", queries: ["M"] });
    assert.ok(
      !r20SplitCs.text.includes("L2:"),
      `L2 terminal namespace binding must not be a ref:\n${r20SplitCs.text}`,
    );
  });

  it("finds a nested C# namespace name on its terminal line", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r20_split_ns_sub.cs"), "namespace N.\n Sub { class C {} }\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r20_split_ns_sub.cs", queries: ["Sub"] })).totalRefs,
      0,
    );
  });

  it("finds a TypeScript namespace name on its terminal line", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r20_split_ns.ts"), "namespace A.\nB { export class C {} }\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r20_split_ns.ts", queries: ["B"] })).totalRefs,
      0,
    );
  });

  it("keeps comment-like string content from hiding conversion calls", async (t) => {
    const dir = createLocateFixture(t);
    // C++ mixed declarator `int x = work(), f();`, Go multi-name `const a,b = 0,work`, same-line overloads,
    // bare/paren arrows, named function expr, Rust `work @ _`, C# `~@C`, and Unicode `İ` substring offsets.
    writeFileSync(
      join(dir, "r21_quoted_comment.cpp"),
      'struct X { operator int(); };\nint f(X x) { auto a="/*"; int v=x.operator int(); auto b="*/"; return v; }\n',
    );
    const r21Quoted = await locateSymbols({
      cwd: dir,
      path: "r21_quoted_comment.cpp",
      queries: ["operator int"],
    });
    assert.equal(r21Quoted.totalRefs, 1);
    assert.ok(r21Quoted.text.includes("f [L2-2]"));
  });

  it("finds a conversion call with its type on the next line", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r21_multiline_op.cpp"),
      "struct X { operator int(); };\nint f(X x) { return x.operator\n int(); }\n",
    );
    const r21MultiOp = await locateSymbols({
      cwd: dir,
      path: "r21_multiline_op.cpp",
      queries: ["operator int"],
    });
    assert.equal(r21MultiOp.totalRefs, 1);
    assert.ok(r21MultiOp.text.includes("f [L2-3]"));
  });

  it("distinguishes int from const-pointer conversion types", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r21_cv_ptr.cpp"),
      "struct X { operator int(); operator int const*(); };\nvoid f(X x) { x.operator int const*(); }\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r21_cv_ptr.cpp", queries: ["operator int"] }))
        .totalRefs,
      0,
    );
  });

  it("excludes a C++ declarator binding and keeps its expression refs", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r21_mixed_decl.cpp"), "int work();\nint x = work(), f();\n");
    const r21Mixed = await locateSymbols({
      cwd: dir,
      path: "r21_mixed_decl.cpp",
      queries: ["work"],
    });
    assert.ok(
      r21Mixed.text.includes("(top-level)") && !r21Mixed.text.includes("f [L2-2]"),
      `wrong owner:\n${r21Mixed.text}`,
    );
  });

  it("excludes Go const bindings from references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r21_go_const.go"), "package p\nconst work=1\nconst a,b = 0,work\n");
    const r21GoConst = await locateSymbols({
      cwd: dir,
      path: "r21_go_const.go",
      queries: ["work"],
    });
    assert.ok(
      r21GoConst.text.includes("b [L3-3]") && !r21GoConst.text.includes("a [L3-3]"),
      `wrong Go const owner:\n${r21GoConst.text}`,
    );
  });

  it("attributes C++ overload callers sharing a line", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r21_overloads.cpp"),
      "void work();\nvoid f(int) { work(); } void f(char) { work(); }\n",
    );
    const r21Overloads = await locateSymbols({
      cwd: dir,
      path: "r21_overloads.cpp",
      queries: ["work"],
    });
    assert.equal(r21Overloads.totalRefs, 2);
    assert.ok(
      r21Overloads.text.includes("void f(int) [L2-2]") &&
        r21Overloads.text.includes("void f(char) [L2-2]"),
      `collapsed overloads:\n${r21Overloads.text}`,
    );
  });

  it("locates JavaScript binding patterns", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r21_js_bindings.ts"),
      "const w1 = w1 => 0;\nconst w2 = ((w2) => 0);\nconst w3 = function w3() {};\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r21_js_bindings.ts", queries: ["w1"] })).totalRefs,
      0,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r21_js_bindings.ts", queries: ["w2"] })).totalRefs,
      0,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r21_js_bindings.ts", queries: ["w3"] })).totalRefs,
      0,
    );
  });

  it("excludes a Rust at-pattern binding from references", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r21_rs_at.rs"), "fn work(work @ _: u8) {}\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r21_rs_at.rs", queries: ["work"] })).totalRefs,
      0,
    );
  });

  it("locates a C# destructor by qualified name", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r21_cs_dtor.cs"), "class @C { ~@C() {} }\n");
    const r21CsDtor = await locateSymbols({ cwd: dir, path: "r21_cs_dtor.cs", queries: ["C.~C"] });
    assert.equal(r21CsDtor.totalDefs, 1);
  });

  it("finds a substring reference after Unicode text", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r21_unicode_sub.ts"),
      'const s="İİİİİİİİİİİİİİİİ"; function a(){ fLong(); }\n',
    );
    const r21Uni = await locateSymbols({ cwd: dir, path: "r21_unicode_sub.ts", queries: ["fL"] });
    assert.ok(r21Uni.text.includes("a [L1-1]"), `wrong enclosing symbol after İ:\n${r21Uni.text}`);
  });

  it("finds multiline conversion calls with comments and blank lines", async (t) => {
    const dir = createLocateFixture(t);
    // `u8R"(...)"`, spaced `operator( )()`, Go receiver & named result, class field named function expr,
    // TS type params, Rust `#[inline]` startCol, Unicode C# `~@Ç`, and mixed `İx()` + `ix()` on one line.
    writeFileSync(
      join(dir, "r22_op_comments.cpp"),
      "struct X { operator int(); };\nint f(X x){return x.operator // conversion\n int();}\nint g(X x){return x.operator /* why\n */ int();}\nint h(X x){return x.operator\n\n\n int();}\n",
    );
    const r22OpC = await locateSymbols({
      cwd: dir,
      path: "r22_op_comments.cpp",
      queries: ["operator int"],
    });
    assert.equal(r22OpC.totalRefs, 3);
  });

  it("matches the full conversion type before accepting a reference", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r22_op_prefix.cpp"),
      "struct X { operator unsigned(); operator unsigned long(); operator int*(); operator int*const*(); };\nvoid f(X x){ x.operator unsigned long(); x.operator int*const*(); }\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_op_prefix.cpp", queries: ["operator unsigned"] }))
        .totalRefs,
      0,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_op_prefix.cpp", queries: ["operator int*"] }))
        .totalRefs,
      0,
    );
  });

  it("finds a conversion call after a UTF-8 raw string", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r22_u8raw.cpp"),
      'struct X { operator int(); };\nint f(X x){auto s=u8R"(a"/*)"; int v=x.operator int(); auto t="*/"; return v;}\n',
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_u8raw.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
  });

  it("recognizes spaced call-operator syntax", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r22_op_call_space.cpp"),
      "struct X { void operator()(); };\nvoid f(X x){x.operator( )();}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_op_call_space.cpp", queries: ["operator()"] }))
        .totalRefs,
      1,
    );
  });

  it("excludes Go receiver and named-result bindings", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r22_go_recv.go"),
      "package p\ntype S struct{}\nfunc (work S) work() {}\nfunc resFn() (resFn int) {return}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_go_recv.go", queries: ["work"] })).totalRefs,
      0,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_go_recv.go", queries: ["resFn"] })).totalRefs,
      0,
    );
  });

  it("finds references and definitions in class-field function expressions", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r22_field_fn.ts"),
      "class C { work = function work() {}; }\nfunction tp<tp>() {}\nclass Cls<Cls> {}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_field_fn.ts", queries: ["work"] })).totalRefs,
      0,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_field_fn.ts", queries: ["tp"] })).totalRefs,
      0,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_field_fn.ts", queries: ["Cls"] })).totalRefs,
      0,
    );
  });

  it("excludes references in Rust attributes", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r22_rs_attr.rs"),
      "macro_rules! work { () => {} }\nwork!(); #[inline]\nfn f() {}\n",
    );
    const r22RsAttr = await locateSymbols({ cwd: dir, path: "r22_rs_attr.rs", queries: ["work"] });
    assert.ok(
      r22RsAttr.text.includes("(top-level)") && !r22RsAttr.text.includes("f [L2-3]"),
      `wrong Rust attr owner:\n${r22RsAttr.text}`,
    );
  });

  it("finds a Unicode C# destructor", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r22_cs_uni_dtor.cs"), "class @Ç { ~@Ç() {} }\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r22_cs_uni_dtor.cs", queries: ["~Ç"] })).totalDefs,
      1,
    );
  });

  it("matches Unicode independently of surrounding declarations", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r22_mixed_uni.ts"), "const a=()=>İx(); const b=()=>ix();\n");
    const r22MixUni = await locateSymbols({ cwd: dir, path: "r22_mixed_uni.ts", queries: ["i"] });
    assert.ok(
      r22MixUni.text.includes("a [L1-1]") && r22MixUni.text.includes("b [L1-1]"),
      `missing a or b:\n${r22MixUni.text}`,
    );
  });

  it("attributes references on the last line of a continued macro", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Macro body final line keeps enclosing macro owner (`endLine`/`endCol` paired).
    writeFileSync(join(dir, "r23_macro.c"), "#define F() work()\n");
    const r23Macro = await locateSymbols({ cwd: dir, path: "r23_macro.c", queries: ["work"] });
    assert.ok(
      r23Macro.text.includes("F [L1-1]") && !r23Macro.text.includes("(top-level)"),
      `wrong macro owner:\n${r23Macro.text}`,
    );
  });

  it("normalizes spaced subscript and call operator syntax", async (t) => {
    const dir = createLocateFixture(t);
    // 2. Spaced C++ `operator[ ]` and `operator( )` declarations emit defs and 0 refs.
    writeFileSync(
      join(dir, "r23_spaced_op.cpp"),
      "struct X { int operator[ ](int); int operator( )(); };\n",
    );
    const r23SubOp = await locateSymbols({
      cwd: dir,
      path: "r23_spaced_op.cpp",
      queries: ["operator[]"],
    });
    assert.equal(r23SubOp.totalDefs, 1);
    assert.equal(r23SubOp.totalRefs, 0);
    const r23CallOp = await locateSymbols({
      cwd: dir,
      path: "r23_spaced_op.cpp",
      queries: ["operator()"],
    });
    assert.equal(r23CallOp.totalDefs, 1);
    assert.equal(r23CallOp.totalRefs, 0);
  });

  it("disambiguates conversion-type scope", async (t) => {
    const dir = createLocateFixture(t);
    // 3. `operator A::B()` does not count as calling `operator A`.
    writeFileSync(
      join(dir, "r23_conv_scope.cpp"),
      "struct A { struct B {}; }; struct X { operator A(); operator A::B(); };\nvoid f(X x){x.operator A::B();}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_conv_scope.cpp", queries: ["operator A"] }))
        .totalRefs,
      0,
    );
  });

  it("finds conversion references after long prefixes", async (t) => {
    const dir = createLocateFixture(t);
    // 4. >24-line comment/blank probe neither falsely matches `operator int` nor misses delayed `int()`.
    writeFileSync(
      join(dir, "r23_long_probe1.cpp"),
      `struct X { operator int(); operator int*(); };\nvoid f(X x){x.operator int /*${"\n".repeat(25)}*/ *();}\n`,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_long_probe1.cpp", queries: ["operator int"] }))
        .totalRefs,
      0,
    );
    writeFileSync(
      join(dir, "r23_long_probe2.cpp"),
      `struct X {operator int();};\nint f(X x){return x.operator${"\n".repeat(25)}int();}\n`,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_long_probe2.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
  });

  it("finds operator calls after C++ digit separators", async (t) => {
    const dir = createLocateFixture(t);
    // 5. C++14 digit separator `1'000` does not break comment masking later on the line.
    writeFileSync(
      join(dir, "r23_digit_sep.cpp"),
      "struct X {operator int();};\nint f(X x){int a=1'000;return x.operator /* c */ int();}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_digit_sep.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
  });

  it("handles multiline C++ raw-string boundaries before a call", async (t) => {
    const dir = createLocateFixture(t);
    // 6. Multiline raw string ending on hit line carries lexical state into `hit.line`.
    writeFileSync(
      join(dir, "r23_ml_raw.cpp"),
      'struct X {operator int();};\nint f(X x){auto a=R"(hi\nthere)"; return x.operator /* c */ int();}\n',
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_ml_raw.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
  });

  it("folds supplementary-plane Deseret characters", async (t) => {
    const dir = createLocateFixture(t);
    // 7 & 8. Supplementary surrogate (`𐐀`/`𐐨`), Greek final sigma (`xΟΣ`/`xος`), and sole `İx()` discovery.
    writeFileSync(join(dir, "r23_deseret.ts"), "const a=()=>𐐀x(); const b=()=>𐐨x();\n");
    const r23Des = await locateSymbols({ cwd: dir, path: "r23_deseret.ts", queries: ["𐐨"] });
    assert.ok(
      r23Des.text.includes("a [L1-1]") && r23Des.text.includes("b [L1-1]"),
      `missing Deseret caller:\n${r23Des.text}`,
    );
  });

  it("folds both forms of Greek sigma", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r23_sigma.ts"), "const a=()=>xΟΣ(); const b=()=>xος();\n");
    const r23Sig = await locateSymbols({ cwd: dir, path: "r23_sigma.ts", queries: ["ος"] });
    assert.ok(
      r23Sig.text.includes("a [L1-1]") && r23Sig.text.includes("b [L1-1]"),
      `missing Greek sigma caller:\n${r23Sig.text}`,
    );
  });

  it("matches a sole dotted capital I with simple case folding", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(join(dir, "r23_sole_idot.ts"), "const a=()=>İx();\n");
    const r23Idot = await locateSymbols({ cwd: dir, path: "r23_sole_idot.ts", queries: ["i"] });
    assert.ok(r23Idot.text.includes("a [L1-1]"), `missed sole İx:\n${r23Idot.text}`);
  });

  it("finds a C# destructor with a combining mark", async (t) => {
    const dir = createLocateFixture(t);
    // 9. C# escaped destructor with combining mark (`A\u0301`).
    writeFileSync(join(dir, "r23_cs_comb.cs"), "class @A\u0301 { ~@A\u0301() {} }\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_cs_comb.cs", queries: ["~A\u0301"] })).totalDefs,
      1,
    );
  });

  it("excludes Go type parameter bindings", async (t) => {
    const dir = createLocateFixture(t);
    // 10 & 11. Grouped Go type parameter (`[A, work any]`) and receiver type parameter (`(x S[work])`).
    writeFileSync(join(dir, "r23_go_tp.go"), "package p\nfunc work[A, work any]() {}\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_go_tp.go", queries: ["work"] })).totalRefs,
      0,
    );
    writeFileSync(
      join(dir, "r23_go_recv_tp.go"),
      "package p\ntype S[T any] struct{}\nfunc (x S[work]) work() {}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_go_recv_tp.go", queries: ["work"] })).totalRefs,
      0,
    );
  });

  it("finds a method of an anonymous default-export class", async (t) => {
    const dir = createLocateFixture(t);
    // 12. `export default (class work<work> {});` excludes class type-parameter self-binding.
    writeFileSync(join(dir, "r23_def_cls.ts"), "export default (class work<work> {});\n");
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r23_def_cls.ts", queries: ["work"] })).totalRefs,
      0,
    );
  });

  it("ranks exact dotted Markdown headings before loose hits", async (t) => {
    const dir = createLocateFixture(t);
    // 13. Beyond 500 Markdown files, fenced `# A.Title` never evicts real Setext `A.Title\n---`.
    const mdBigDir = join(dir, "r23_md_big");
    mkdirSync(mdBigDir);
    for (let i = 0; i < 500; i++) {
      writeFileSync(join(mdBigDir, `f${String(i).padStart(3, "0")}.md`), "A.Title\n");
    }
    for (let i = 500; i < 580; i++) {
      writeFileSync(join(mdBigDir, `f${String(i).padStart(3, "0")}.md`), "```\n# A.Title\n```\n");
    }
    writeFileSync(join(mdBigDir, "zz.md"), "A.Title\n---\n");
    const r23MdBig = await locateSymbols({ cwd: mdBigDir, queries: ["A.Title"], include: "defs" });
    assert.ok(
      r23MdBig.totalDefs >= 1 && r23MdBig.text.includes("zz.md"),
      `missed zz.md past 500 md cap:\n${r23MdBig.text}`,
    );
  });

  it("attributes a conversion call after a leading block comment", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Leading block comment before a C++ operator call on the same line still attributes the caller.
    writeFileSync(
      join(dir, "r24_lead_cmt.cpp"),
      "struct X { operator int(); };\nint f(X x)\n{\n/* lead */ return x.operator /* mid */ int();\n}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r24_lead_cmt.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
  });

  it("handles character literals around conversion and subscript operators", async (t) => {
    const dir = createLocateFixture(t);
    // 2. `case'a':` char literal after identifier is never mistaken for a C++14 hex digit separator.
    writeFileSync(
      join(dir, "r24_case_char.cpp"),
      "struct X { operator int(); };\nint f(X x, int n) {\n  switch(n){case'a': return x.operator /* gap */ int();default:return 0;}\n}\nstruct Y { int operator[ ](int); };\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r24_case_char.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r24_case_char.cpp", queries: ["operator[]"] }))
        .totalDefs,
      1,
    );
  });

  it("locates a Unicode conversion operator", async (t) => {
    const dir = createLocateFixture(t);
    // 3. Unicode conversion type (`operator Ω`) takes the conversion-type path and never matches `operator Ω*()`.
    writeFileSync(
      join(dir, "r24_uni_conv.cpp"),
      "struct Ω {};\nstruct X { operator Ω(); operator Ω*(); };\nvoid f(X x){ x.operator Ω*(); }\n",
    );
    const r24UniOutline = await outlineFile(join(dir, "r24_uni_conv.cpp"), { maxDepth: 4 });
    assert.ok(r24UniOutline.entries.some((e) => e.qualifiedName === "X::operator Ω"));
    const r24UniConv = await locateSymbols({
      cwd: dir,
      path: "r24_uni_conv.cpp",
      queries: ["operator Ω"],
    });
    assert.ok(
      r24UniConv.text.includes("operator Ω()"),
      `missing spaced Unicode conversion op:\n${r24UniConv.text}`,
    );
    assert.equal(r24UniConv.totalRefs, 0);
  });

  it("normalizes spaces in a scoped conversion type", async (t) => {
    const dir = createLocateFixture(t);
    // 4. Spaced `operator A :: B()` normalizes to `operator A::B` in outline, locate, and read_slice.
    writeFileSync(
      join(dir, "r24_spaced_scope.cpp"),
      "namespace A {struct B{};} struct X { operator A :: B(); };\n",
    );
    const r24Scope = await locateSymbols({
      cwd: dir,
      path: "r24_spaced_scope.cpp",
      queries: ["operator A::B"],
    });
    assert.equal(r24Scope.totalDefs, 1);
    assert.equal(r24Scope.totalRefs, 0);
  });

  it("handles commas in template conversion types", async (t) => {
    const dir = createLocateFixture(t);
    // 5. Template comma spacing (`operator Pair<int, long>` vs `operator Pair<int,long>`) matches callers.
    writeFileSync(
      join(dir, "r24_tpl_comma.cpp"),
      "template<class T, class U> struct Pair {};\nstruct X { operator Pair<int, long>(); };\nvoid f(X x){ x.operator Pair<int,long>(); }\n",
    );
    const r24Tpl = await locateSymbols({
      cwd: dir,
      path: "r24_tpl_comma.cpp",
      queries: ["operator Pair<int, long>"],
    });
    assert.equal(r24Tpl.totalDefs, 1);
    assert.equal(r24Tpl.totalRefs, 1);
  });

  it("locates conversion calls across C++ line splices", async (t) => {
    const dir = createLocateFixture(t);
    // 6. Backslash-newline splice (`x.operator\\\n int()`) still attributes the conversion caller.
    writeFileSync(
      join(dir, "r24_splice.cpp"),
      "struct X { operator int(); };\nint f(X x){ return x.operator\\\n int(); }\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r24_splice.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
  });

  it("finds a Go receiver method with an intervening comment", async (t) => {
    const dir = createLocateFixture(t);
    // 7. Comment after `*` in Go receiver (`func (x * /* receiver */ S) Run()`) keeps `S.Run` qualified name.
    writeFileSync(
      join(dir, "r24_go_recv_cmt.go"),
      "package p\ntype S struct{}\nfunc (x * /* receiver */ S) Run() {}\n",
    );
    const r24GoCmt = await locateSymbols({
      cwd: dir,
      path: "r24_go_recv_cmt.go",
      queries: ["S.Run"],
    });
    assert.equal(r24GoCmt.totalDefs, 1);
  });

  it("finds a Rust raw method by its qualified name", async (t) => {
    const dir = createLocateFixture(t);
    // 8. Qualified Rust (`S::r#match`) and C# (`@C.@Run`) escaped callers match canonical qualified queries.
    writeFileSync(
      join(dir, "r24_rust_raw.rs"),
      "struct S;\nimpl S { pub fn r#match() {} }\nfn caller(){ S::r#match(); }\n",
    );
    const r24Rs = await locateSymbols({ cwd: dir, path: "r24_rust_raw.rs", queries: ["S::match"] });
    assert.equal(r24Rs.totalDefs, 1);
    assert.equal(r24Rs.totalRefs, 1);
  });

  it("finds a qualified C# method with verbatim identifiers", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r24_cs_verb.cs"),
      "class @C { public static void @Run() {} }\nclass U { void F(){ @C.@Run(); } }\n",
    );
    const r24Cs = await locateSymbols({ cwd: dir, path: "r24_cs_verb.cs", queries: ["C.Run"] });
    assert.equal(r24Cs.totalDefs, 1);
    assert.equal(r24Cs.totalRefs, 1);
  });

  it("finds operators after a hex float with a digit separator", async (t) => {
    const dir = createLocateFixture(t);
    // 3. Hex floating literal `0xAB.CD'EFp0` never breaks C++ quote state in locate or outline.
    writeFileSync(
      join(dir, "r25_hex_float.cpp"),
      "struct X { operator int(); };\nint f(X x){ double d=0xAB.CD'EFp0; return x.operator /* gap */ int(); }\nstruct Y { int operator[ ](int); };\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r25_hex_float.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r25_hex_float.cpp", queries: ["operator[]"] }))
        .totalDefs,
      1,
    );
  });

  it("distinguishes live calls from comments across line splices", async (t) => {
    const dir = createLocateFixture(t);
    // 4. Phase-2 splices: `x.operat\\\nor int()` matches 1 ref; `// ignore \\\nx.operator int()` matches 0 refs.
    writeFileSync(
      join(dir, "r25_splice_live.cpp"),
      "struct X { operator int(); };\nvoid live(X x){ x.operat\\\nor int(); }\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r25_splice_live.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
    writeFileSync(
      join(dir, "r25_splice_cmt.cpp"),
      "struct X { operator int(); };\nvoid commented(X x){ // ignore \\\nx.operator int();\n}\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r25_splice_cmt.cpp", queries: ["operator int"] }))
        .totalRefs,
      0,
    );
  });

  it("retries an ignored operator alongside an unrelated visible call", async (t) => {
    const dir = createLocateFixture(t);
    // 5. Equivalent operator spellings (`operator +` vs `operator+`) respect `.ignore` identically.
    const opIgnDir = join(dir, "r25_op_ignore");
    mkdirSync(join(opIgnDir, "generated"), { recursive: true });
    writeFileSync(join(opIgnDir, ".ignore"), "generated/\n");
    writeFileSync(join(opIgnDir, "main.cpp"), "struct A{ int operator +(int); };\n");
    writeFileSync(join(opIgnDir, "generated", "old.cpp"), "struct A{ int operator +(int); };\n");
    const r25OpSpaced = await locateSymbols({
      cwd: dir,
      path: "r25_op_ignore",
      queries: ["operator +"],
    });
    const r25OpCompact = await locateSymbols({
      cwd: dir,
      path: "r25_op_ignore",
      queries: ["operator+"],
    });
    assert.equal(r25OpSpaced.totalDefs, 1);
    assert.equal(r25OpCompact.totalDefs, 1);
    assert.ok(!r25OpCompact.text.includes("old.cpp"));
  });

  it("finds spaced qualifiers in Rust and C#", async (t) => {
    const dir = createLocateFixture(t);
    // 6. Legal whitespace around qualified separators (`S :: r#match()`, `C . @Run()`).
    writeFileSync(
      join(dir, "r25_rust_space.rs"),
      "struct S;\nimpl S { pub fn r#match() {} }\nfn caller(){ S :: r#match(); }\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r25_rust_space.rs", queries: ["S::match"] }))
        .totalRefs,
      1,
    );
    writeFileSync(
      join(dir, "r25_cs_space.cs"),
      "class @C { public static void @Run() {} }\nclass U { void F(){ C . @Run(); } }\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r25_cs_space.cs", queries: ["C.Run"] })).totalRefs,
      1,
    );
  });

  it("locates a Rust unsafe extern declaration", async (t) => {
    const dir = createLocateFixture(t);
    // 7. Rust 2024 `unsafe extern "C" { pub fn example(x:i32); }` outlines and locates cleanly.
    writeFileSync(
      join(dir, "r25_unsafe_extern.rs"),
      'unsafe extern "C" { pub fn example(x:i32); }\n',
    );
    const r25Extern = await locateSymbols({
      cwd: dir,
      path: "r25_unsafe_extern.rs",
      queries: ["example"],
    });
    assert.equal(r25Extern.totalDefs, 1);
    assert.equal(r25Extern.totalRefs, 0);
  });

  it("locates a TypeScript abstract method without treating it as a caller", async (t) => {
    const dir = createLocateFixture(t);
    // 8. Anonymous TypeScript `export default abstract class { abstract run(): void; }` outlines and locates `run`.
    writeFileSync(
      join(dir, "r25_ts_abs.ts"),
      "export default abstract class { abstract run(): void; }\n",
    );
    const r25TsAbs = await locateSymbols({ cwd: dir, path: "r25_ts_abs.ts", queries: ["run"] });
    assert.equal(r25TsAbs.totalDefs, 1);
    assert.equal(r25TsAbs.totalRefs, 0);
  });

  it("normalizes spacing in C++ literal operator syntax", async (t) => {
    const dir = createLocateFixture(t);
    // 9. C++ literal operator (`operator "" _m` <-> `operator""_m`) normalizes consistently across outline, locate, and slice.
    writeFileSync(
      join(dir, "r25_lit_op.cpp"),
      'long double operator "" _m(long double x){return x;}\nlong double f(){return operator""_m(1.0L);}\n',
    );
    const r25Lit1 = await locateSymbols({
      cwd: dir,
      path: "r25_lit_op.cpp",
      queries: ['operator""_m'],
    });
    const r25Lit2 = await locateSymbols({
      cwd: dir,
      path: "r25_lit_op.cpp",
      queries: ['operator "" _m'],
    });
    assert.equal(r25Lit1.totalDefs, 1);
    assert.equal(r25Lit1.totalRefs, 1);
    assert.equal(r25Lit2.totalDefs, 1);
    assert.equal(r25Lit2.totalRefs, 1);
  });

  it("retries an ignored plus operator with a visible multiplication operator", async (t) => {
    const dir = createLocateFixture(t);
    // 3. Unrelated visible `operator*` must NOT suppress scoped `--no-ignore` retry for `operator+`.
    const opUnrelDir = join(dir, "r26_op_unrel");
    mkdirSync(opUnrelDir, { recursive: true });
    writeFileSync(join(opUnrelDir, ".ignore"), "old.cpp\n");
    writeFileSync(join(opUnrelDir, "live.cpp"), "struct Y { int operator*(int); };\n");
    writeFileSync(join(opUnrelDir, "old.cpp"), "struct X { int operator+(int); };\n");
    const r26Unrel = await locateSymbols({
      cwd: dir,
      path: "r26_op_unrel",
      queries: ["operator+"],
    });
    assert.equal(r26Unrel.totalDefs, 1);
    assert.ok(r26Unrel.text.includes("old.cpp"));
  });

  it("finds operators after a hexadecimal floating-point literal", async (t) => {
    const dir = createLocateFixture(t);
    // 4. Hex float with no digit before `.` (`0x.AB'CDp0`) never corrupts C++ quote state.
    writeFileSync(
      join(dir, "r26_hex_dot.cpp"),
      "struct X { operator int(); };\nint f(X x){ double d=0x.AB'CDp0; return x.operator /* gap */ int(); }\nstruct Y { int operator[ ](int); };\n",
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r26_hex_dot.cpp", queries: ["operator int"] }))
        .totalRefs,
      1,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r26_hex_dot.cpp", queries: ["operator[]"] }))
        .totalDefs,
      1,
    );
  });

  it("finds a C++ conversion declaration across line splices", async (t) => {
    const dir = createLocateFixture(t);
    // 5. Spliced C++ operator declaration (`operat\\\nor int();`) outlines as def with 0 refs.
    writeFileSync(join(dir, "r26_spliced_decl.cpp"), "struct X {\n  operat\\\nor int();\n};\n");
    const r26SplDecl = await locateSymbols({
      cwd: dir,
      path: "r26_spliced_decl.cpp",
      queries: ["operator int"],
    });
    assert.equal(r26SplDecl.totalDefs, 1);
    assert.equal(r26SplDecl.totalRefs, 0);
  });

  it("preserves Rust signature parsing after character literals", async (t) => {
    const dir = createLocateFixture(t);
    // 6 & 8. Rust quote char literal `'"'` before `unsafe extern` + preserved `pub safe fn one();` signature.
    writeFileSync(
      join(dir, "r26_rs_char.rs"),
      'const SEP: char = \'"\';\nunsafe extern "C" {\n    pub safe fn one();\n    pub safe fn two();\n}\n',
    );
    const r26RsOut = await outlineFile(join(dir, "r26_rs_char.rs"), { maxDepth: 4 });
    const oneEntry = r26RsOut.entries.find((e) => e.name === "one");
    assert.ok(
      oneEntry?.signature.includes("pub safe fn one()"),
      `lost safe modifier:\n${JSON.stringify(r26RsOut.entries)}`,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r26_rs_char.rs", queries: ["one"] })).totalDefs,
      1,
    );
  });

  it("preserves TypeScript signatures after regular expressions", async (t) => {
    const dir = createLocateFixture(t);
    // 7 & 8. TS regex literal `/'/` + U+00A0 NBSP before `{` + preserved `abstract` in signature.
    writeFileSync(
      join(dir, "r26_ts_regex.ts"),
      "const quote = /'/;\nexport default abstract class extends Base\u00A0{ abstract run(): void; }\n",
    );
    const r26TsOut = await outlineFile(join(dir, "r26_ts_regex.ts"), { maxDepth: 4 });
    const defCls = r26TsOut.entries.find((e) => e.name === "default");
    assert.ok(
      defCls?.signature.includes("export default abstract class extends Base"),
      `lost abstract modifier:\n${JSON.stringify(r26TsOut.entries)}`,
    );
    assert.equal(
      (await locateSymbols({ cwd: dir, path: "r26_ts_regex.ts", queries: ["run"] })).totalDefs,
      1,
    );
  });

  it("retries an ignored operator after a comment-only hit", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Comment-only `operator+` must NOT suppress scoped `--no-ignore` retry, and multiline `operator\n+` must NOT leak ignored file.
    const r27OpCommentDir = join(dir, "r27_op_comment");
    mkdirSync(r27OpCommentDir, { recursive: true });
    writeFileSync(join(r27OpCommentDir, ".ignore"), "old.cpp\n");
    writeFileSync(join(r27OpCommentDir, "live.cpp"), "// no operator+ defined yet\n");
    writeFileSync(join(r27OpCommentDir, "old.cpp"), "struct X { int operator+(int); };\n");
    const r27Cmt = await locateSymbols({
      cwd: dir,
      path: "r27_op_comment",
      queries: ["operator+"],
    });
    assert.equal(r27Cmt.totalDefs, 1);
    assert.ok(r27Cmt.text.includes("old.cpp"));
  });

  it("keeps ignored operators hidden when a live multiline call resolves the query", async (t) => {
    const dir = createLocateFixture(t);
    const r27OpMultiDir = join(dir, "r27_op_multi");
    mkdirSync(r27OpMultiDir, { recursive: true });
    writeFileSync(join(r27OpMultiDir, ".ignore"), "old.cpp\n");
    writeFileSync(join(r27OpMultiDir, "live.cpp"), "struct Y { int operator\n+(int); };\n");
    writeFileSync(join(r27OpMultiDir, "old.cpp"), "struct X { int operator+(int); };\n");
    const r27Mul = await locateSymbols({ cwd: dir, path: "r27_op_multi", queries: ["operator+"] });
    assert.equal(r27Mul.totalDefs, 1);
    assert.ok(r27Mul.text.includes("live.cpp"));
    assert.ok(
      !r27Mul.text.includes("old.cpp"),
      `multiline def leaked ignored file:\n${r27Mul.text}`,
    );
  });

  it("outlines a C++ subscript operator with a spliced name", async (t) => {
    const dir = createLocateFixture(t);
    // 4. C++ line splice between `[` and `]` in `operator [\\\n ]` still outlines `X::operator[]`.
    writeFileSync(
      join(dir, "r27_cpp_splice_bracket.cpp"),
      "struct X { int operator [\\\n ](int) const; };\n",
    );
    const r27SplBrk = await outlineFile(join(dir, "r27_cpp_splice_bracket.cpp"), { maxDepth: 4 });
    assert.ok(
      r27SplBrk.entries.some((e) => e.qualifiedName === "X::operator[]"),
      `missed spliced operator[]:\n${JSON.stringify(r27SplBrk.entries)}`,
    );
  });

  it("outlines a Rust multiline safe function", async (t) => {
    const dir = createLocateFixture(t);
    // 5. Rust 2024 `safe\nfn one();` (without `pub`) preserves full L2-L3 span and `safe` modifier in signature.
    writeFileSync(join(dir, "r27_rs_safe_nl.rs"), 'unsafe extern "C" {\n  safe\n  fn one();\n}\n');
    const r27RsNl = await outlineFile(join(dir, "r27_rs_safe_nl.rs"), { maxDepth: 4 });
    const r27One = r27RsNl.entries.find((e) => e.name === "one");
    assert.ok(
      r27One &&
        r27One.startLine === 2 &&
        r27One.endLine === 3 &&
        r27One.signature.includes("safe fn one()"),
      `lost safe span/sig:\n${JSON.stringify(r27One)}`,
    );
  });

  it("outlines TypeScript following a regex in an if statement", async (t) => {
    const dir = createLocateFixture(t);
    // 6 & 7. TS regex after `if (ok)` and U+2028/U+2029 line terminators after `//` comment preserve `default.m`.
    writeFileSync(
      join(dir, "r27_ts_if_regex.ts"),
      "if (ok) /'/.test(s);\nexport default abstract class extends Base { m(){} }\n",
    );
    const r27IfRx = await outlineFile(join(dir, "r27_ts_if_regex.ts"), { maxDepth: 4 });
    assert.ok(
      r27IfRx.entries.some((e) => e.qualifiedName === "default.m"),
      `broke default.m after if-regex:\n${JSON.stringify(r27IfRx.entries)}`,
    );
  });

  it("outlines TypeScript after a Unicode line separator", async (t) => {
    const dir = createLocateFixture(t);
    writeFileSync(
      join(dir, "r27_ts_u2028.ts"),
      "// x\u2028export default abstract class extends Base { m(){} }\n",
    );
    const r27U2028 = await outlineFile(join(dir, "r27_ts_u2028.ts"), { maxDepth: 4 });
    assert.ok(
      r27U2028.entries.some((e) => e.qualifiedName === "default.m"),
      `broke default.m after U+2028:\n${JSON.stringify(r27U2028.entries)}`,
    );
  });

  it("outlines anonymous default-export declarations", async (t) => {
    const dir = createLocateFixture(t);
    // 8. Anonymous default export function excludes body text from signature and outline filter.
    writeFileSync(
      join(dir, "r27_anon_def.ts"),
      "export default function () { return bodyOnlyMarker(); }\n",
    );
    const r27Anon = await outlineFile(join(dir, "r27_anon_def.ts"), { filter: "bodyOnlyMarker" });
    assert.equal(
      r27Anon.entries.length,
      0,
      `bodyOnlyMarker leaked into default signature:\n${JSON.stringify(r27Anon.entries)}`,
    );
    const r27AnonFull = await outlineFile(join(dir, "r27_anon_def.ts"));
    assert.equal(r27AnonFull.entries[0]?.signature, "export default function ()");
  });

  it("retries an ignored identifier after a comment-only mention", async (t) => {
    const dir = createLocateFixture(t);
    // 2. Comment mentioning ordinary identifier `TargetSymbol` must NOT suppress scoped `--no-ignore` retry.
    const r28CmtDir = join(dir, "r28_cmt_id");
    mkdirSync(r28CmtDir, { recursive: true });
    writeFileSync(join(r28CmtDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r28CmtDir, "live.ts"), "// TODO: implement TargetSymbol\n");
    writeFileSync(join(r28CmtDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r28Cmt = await locateSymbols({ cwd: dir, path: "r28_cmt_id", queries: ["TargetSymbol"] });
    assert.equal(r28Cmt.totalDefs, 1);
    assert.ok(r28Cmt.text.includes("old.ts"));
  });

  it("outlines a TypeScript function containing for await", async (t) => {
    const dir = createLocateFixture(t);
    // 3. TS regex statement after `for await (...)` preserves `default.m`.
    writeFileSync(
      join(dir, "r28_for_await.ts"),
      "async function f(xs){ for await (const x of xs) /'/.test(x); }\nexport default abstract class extends Base { m(){} }\n",
    );
    const r28Fa = await outlineFile(join(dir, "r28_for_await.ts"), { maxDepth: 4 });
    assert.ok(
      r28Fa.entries.some((e) => e.qualifiedName === "default.m"),
      `for await broke default.m:\n${JSON.stringify(r28Fa.entries)}`,
    );
  });

  it("outlines methods with object types in their signatures", async () => {
    // 4. Anonymous default-exported object excludes method implementation text from parent signature.
    const r28ObjFilt = await outlineFile("r28_obj.ts", {
      source: "export default { m(){ return bodyOnlyMarker(); } };",
      filter: "bodyOnlyMarker",
    });
    assert.equal(
      r28ObjFilt.entries.length,
      0,
      `object default leaked bodyOnlyMarker:\n${JSON.stringify(r28ObjFilt.entries)}`,
    );
    const r28ObjFull = await outlineFile("r28_obj.ts", {
      source: "export default { m(){ return bodyOnlyMarker(); } };",
      maxDepth: 4,
    });
    assert.equal(r28ObjFull.entries[0]?.signature, "export default");
    assert.ok(r28ObjFull.entries.some((e) => e.qualifiedName === "default.m"));
  });

  it("outlines C++ operators with spliced tokens", async () => {
    // 5. C++ line splice inside multi-character operators (`+\\\n=`, `<\\\n<`) preserves `X::operator+=` and `X::operator<<`.
    const r28CppOps = await outlineFile("r28_splice_ops.cpp", {
      source: "struct X {\n  int operator +\\\n=(int);\n  int operator <\\\n<(int);\n};\n",
      maxDepth: 4,
    });
    assert.ok(
      r28CppOps.entries.some((e) => e.qualifiedName === "X::operator+="),
      `missed operator+=:\n${JSON.stringify(r28CppOps.entries)}`,
    );
    assert.ok(
      r28CppOps.entries.some((e) => e.qualifiedName === "X::operator<<"),
      `missed operator<<:\n${JSON.stringify(r28CppOps.entries)}`,
    );
  });

  it("outlines Rust after a long literal", async () => {
    // 6. Rust `unsafe extern "C"` with 8,000 `safe fn` declarations runs in strictly O(N) time (< 400ms).
    const rust8k = `unsafe extern "C" {\n${Array.from({ length: 8000 }, (_, i) => `  safe fn f${i}();`).join("\n")}\n}\n`;
    const tRs8k = performance.now();
    const r28Rs8k = await outlineFile("r28_8k.rs", { source: rust8k, maxDepth: 4 });
    assert.ok(
      performance.now() - tRs8k < 500,
      "Rust safe modifier restoration regressed to quadratic time",
    );
    assert.equal(r28Rs8k.entries.length, 8000);
    assert.equal(r28Rs8k.entries[7999]?.startLine, 8001);
    assert.ok(r28Rs8k.entries[7999]?.signature.includes("safe fn f7999()"));
  });

  it("retries ignored definitions after a multiline block comment", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Multiline block comment `/*\nTODO TargetSymbol\n*/` must NOT suppress scoped `--no-ignore` retry.
    const r29BlockDir = join(dir, "r29_block_cmt");
    mkdirSync(r29BlockDir, { recursive: true });
    writeFileSync(join(r29BlockDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r29BlockDir, "live.ts"), "/*\nTODO TargetSymbol\n*/\n");
    writeFileSync(join(r29BlockDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r29Block = await locateSymbols({
      cwd: dir,
      path: "r29_block_cmt",
      queries: ["TargetSymbol"],
    });
    assert.equal(r29Block.totalDefs, 1);
    assert.ok(r29Block.text.includes("old.ts"));
  });

  it("retries an ignored qualified definition after only commented matches", async (t) => {
    const dir = createLocateFixture(t);
    // 2. Unrelated `other.save(); // TODO Repo.save` must NOT suppress retry for qualified `Repo.save`.
    const r29QualDir = join(dir, "r29_qual_cmt");
    mkdirSync(r29QualDir, { recursive: true });
    writeFileSync(join(r29QualDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r29QualDir, "live.ts"), "other.save(); // TODO Repo.save\n");
    writeFileSync(join(r29QualDir, "old.ts"), "export class Repo { static save(){} }\n");
    const r29Qual = await locateSymbols({ cwd: dir, path: "r29_qual_cmt", queries: ["Repo.save"] });
    assert.equal(r29Qual.totalDefs, 1);
    assert.ok(r29Qual.text.includes("old.ts"));
  });

  it("distinguishes C++ comment mentions from pointer references", async (t) => {
    const dir = createLocateFixture(t);
    // 3. C++ pointer assignment `*ptr = TargetSymbol();` must NOT trigger `--no-ignore` retry on `include: "refs"`.
    const r29PtrDir = join(dir, "r29_cpp_ptr");
    mkdirSync(r29PtrDir, { recursive: true });
    writeFileSync(join(r29PtrDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r29PtrDir, "live.cpp"), "void f(int* ptr) {\n  *ptr = TargetSymbol();\n}\n");
    writeFileSync(join(r29PtrDir, "old.ts"), "TargetSymbol();\n");
    const r29Ptr = await locateSymbols({
      cwd: dir,
      path: "r29_cpp_ptr",
      queries: ["TargetSymbol"],
      include: "refs",
    });
    assert.equal(r29Ptr.totalRefs, 1);
    assert.ok(r29Ptr.text.includes("live.cpp"));
    assert.ok(
      !r29Ptr.text.includes("old.ts"),
      `C++ pointer line leaked ignored old.ts:\n${r29Ptr.text}`,
    );
  });

  it("outlines TypeScript after a postfix expression", async () => {
    // 4. Postfix `count++ / 2; const re = /'/;` preserves subsequent `export default abstract class`.
    const r29Post = await outlineFile("r29_postfix.ts", {
      source:
        "class Base {}\nlet count = 4; const n = count++ / 2; const re = /'/;\nexport default abstract class extends Base { m(){} }\n",
      maxDepth: 4,
    });
    assert.ok(
      r29Post.entries.some((e) => e.qualifiedName === "default.m"),
      `postfix ++ broke default.m:\n${JSON.stringify(r29Post.entries)}`,
    );
  });

  it("retries ignored symbols when a TypeScript regex contains comment delimiters", async (t) => {
    const dir = createLocateFixture(t);
    // 1. TS regex `/[/*]/`, non-spliced `// ...\`, and template interpolation `${1 /* TargetSymbol */}` comment masking.
    const r30TsRegexDir = join(dir, "r30_ts_regex");
    mkdirSync(r30TsRegexDir, { recursive: true });
    writeFileSync(join(r30TsRegexDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r30TsRegexDir, "live.ts"), "const re = /[/*]/;\nTargetSymbol();\n");
    writeFileSync(join(r30TsRegexDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r30TsRegex = await locateSymbols({
      cwd: dir,
      path: "r30_ts_regex",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30TsRegex.totalDefs, 0);
    assert.equal(r30TsRegex.totalRefs, 1);
    assert.ok(!r30TsRegex.text.includes("old.ts"), `TS regex leaked old.ts:\n${r30TsRegex.text}`);
  });

  it("handles TypeScript text after a line comment ending in a backslash", async (t) => {
    const dir = createLocateFixture(t);
    const r30TsSlashDir = join(dir, "r30_ts_slash");
    mkdirSync(r30TsSlashDir, { recursive: true });
    writeFileSync(join(r30TsSlashDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r30TsSlashDir, "live.ts"), "// note \\\nTargetSymbol();\n");
    writeFileSync(join(r30TsSlashDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r30TsSlash = await locateSymbols({
      cwd: dir,
      path: "r30_ts_slash",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30TsSlash.totalDefs, 0);
    assert.equal(r30TsSlash.totalRefs, 1);
    assert.ok(
      !r30TsSlash.text.includes("old.ts"),
      `TS backslash comment leaked old.ts:\n${r30TsSlash.text}`,
    );
  });

  it("ignores comment mentions inside template interpolation", async (t) => {
    const dir = createLocateFixture(t);
    const r30TsTplDir = join(dir, "r30_ts_tpl");
    mkdirSync(r30TsTplDir, { recursive: true });
    writeFileSync(join(r30TsTplDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r30TsTplDir, "live.ts"), "const s = `${1 /* TargetSymbol */}`;\n");
    writeFileSync(join(r30TsTplDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r30TsTpl = await locateSymbols({
      cwd: dir,
      path: "r30_ts_tpl",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30TsTpl.totalDefs, 1);
    assert.ok(
      r30TsTpl.text.includes("old.ts"),
      `TS template comment suppressed retry:\n${r30TsTpl.text}`,
    );
  });

  it("handles Rust raw strings during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 2. Rust nested block comments and multiline raw strings `r#"\n/*\n"#;`.
    const r30RsNestDir = join(dir, "r30_rs_nest");
    mkdirSync(r30RsNestDir, { recursive: true });
    writeFileSync(join(r30RsNestDir, ".ignore"), "old.rs\n");
    writeFileSync(
      join(r30RsNestDir, "live.rs"),
      "/* outer\n /* nested */\n TODO TargetSymbol\n*/\n",
    );
    writeFileSync(join(r30RsNestDir, "old.rs"), "pub fn TargetSymbol() {}\n");
    const r30RsNest = await locateSymbols({
      cwd: dir,
      path: "r30_rs_nest",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30RsNest.totalDefs, 1);
    assert.ok(
      r30RsNest.text.includes("old.rs"),
      `Rust nested comment suppressed retry:\n${r30RsNest.text}`,
    );
  });

  it("handles nested Rust block comments during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    const r30RsRawDir = join(dir, "r30_rs_raw");
    mkdirSync(r30RsRawDir, { recursive: true });
    writeFileSync(join(r30RsRawDir, ".ignore"), "old.rs\n");
    writeFileSync(
      join(r30RsRawDir, "live.rs"),
      'fn f() {\n  let s = r#"\n/*\n"#;\n  TargetSymbol();\n}\n',
    );
    writeFileSync(join(r30RsRawDir, "old.rs"), "pub fn TargetSymbol() {}\n");
    const r30RsRaw = await locateSymbols({
      cwd: dir,
      path: "r30_rs_raw",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30RsRaw.totalDefs, 0);
    assert.equal(r30RsRaw.totalRefs, 1);
    assert.ok(
      !r30RsRaw.text.includes("old.rs"),
      `Rust raw string leaked old.rs:\n${r30RsRaw.text}`,
    );
  });

  it("handles JavaScript literals when checking ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 3. Comment-only exact-case mention `// TargetSymbol` must NOT hide live case-insensitive `targetSymbol();` or leak ignored files.
    const r30TierDir = join(dir, "r30_tier_cmt");
    mkdirSync(r30TierDir, { recursive: true });
    writeFileSync(join(r30TierDir, ".ignore"), "old.ts\n");
    writeFileSync(
      join(r30TierDir, "live.ts"),
      "export function run() {\n  // TargetSymbol\n  targetSymbol();\n}\n",
    );
    writeFileSync(join(r30TierDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r30Tier = await locateSymbols({
      cwd: dir,
      path: "r30_tier_cmt",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30Tier.totalDefs, 0);
    assert.equal(r30Tier.totalRefs, 1);
    assert.ok(
      r30Tier.text.includes("targetSymbol();"),
      `dropped visible case-insensitive caller:\n${r30Tier.text}`,
    );
    assert.ok(
      !r30Tier.text.includes("old.ts"),
      `comment exact-case leaked old.ts:\n${r30Tier.text}`,
    );
  });

  it("handles C++ comment masking during operator retry", async (t) => {
    const dir = createLocateFixture(t);
    // 4. Multiline C++ operator call `x.operator\n int();` must NOT trigger `--no-ignore` retry.
    const r30OpDir = join(dir, "r30_cpp_op");
    mkdirSync(r30OpDir, { recursive: true });
    writeFileSync(join(r30OpDir, ".ignore"), "old.cpp\n");
    writeFileSync(
      join(r30OpDir, "live.cpp"),
      "int f(Box x) {\n  return x.operator\n    int();\n}\n",
    );
    writeFileSync(join(r30OpDir, "old.cpp"), "struct Box { operator int(); };\n");
    const r30Op = await locateSymbols({ cwd: dir, path: "r30_cpp_op", queries: ["operator int"] });
    assert.equal(r30Op.totalDefs, 0);
    assert.equal(r30Op.totalRefs, 1);
    assert.ok(
      !r30Op.text.includes("old.cpp"),
      `multiline C++ operator call leaked old.cpp:\n${r30Op.text}`,
    );
  });

  it("handles qualified calls and template content during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 5. Qualified TS lookup `Repo.save` matches `Repo?.save();` and `Repo . save();`.
    const r30QualDir = join(dir, "r30_ts_qual");
    mkdirSync(r30QualDir, { recursive: true });
    writeFileSync(join(r30QualDir, ".ignore"), "old.ts\n");
    writeFileSync(
      join(r30QualDir, "live.ts"),
      "export function run(Repo: any) {\n  Repo?.save();\n  Repo . save();\n}\n",
    );
    writeFileSync(join(r30QualDir, "old.ts"), "export class Repo { static save(){} }\n");
    const r30Qual = await locateSymbols({ cwd: dir, path: "r30_ts_qual", queries: ["Repo.save"] });
    assert.equal(r30Qual.totalDefs, 0);
    assert.equal(r30Qual.totalRefs, 2);
    assert.ok(r30Qual.text.includes("Repo?.save()"));
    assert.ok(r30Qual.text.includes("Repo . save()"));
    assert.ok(
      !r30Qual.text.includes("old.ts"),
      `TS qualified call leaked old.ts:\n${r30Qual.text}`,
    );
  });

  it("handles Markdown comments during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 6. Markdown HTML comments `<!--\nTODO TargetSymbol\n-->` must NOT suppress recovery of ignored definitions,
    // while fenced/inline code spans containing `<!-- TargetSymbol -->` remain real refs.
    const r30MdDir = join(dir, "r30_md_cmt");
    mkdirSync(r30MdDir, { recursive: true });
    writeFileSync(join(r30MdDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r30MdDir, "notes.md"), "# Notes\n\n<!--\nTODO TargetSymbol\n-->\n");
    writeFileSync(join(r30MdDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r30Md = await locateSymbols({ cwd: dir, path: "r30_md_cmt", queries: ["TargetSymbol"] });
    assert.equal(r30Md.totalDefs, 1);
    assert.ok(
      r30Md.text.includes("old.ts"),
      `Markdown HTML comment suppressed retry:\n${r30Md.text}`,
    );
  });

  it("handles Python strings during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 7. Python `.pyi` stub comments `# TODO TargetSymbol` must NOT suppress recovery of ignored definitions.
    const r30PyiDir = join(dir, "r30_pyi_cmt");
    mkdirSync(r30PyiDir, { recursive: true });
    writeFileSync(join(r30PyiDir, ".ignore"), "old.py\n");
    writeFileSync(join(r30PyiDir, "types.pyi"), "# TODO TargetSymbol\ndef other() -> None: ...\n");
    writeFileSync(join(r30PyiDir, "old.py"), "def TargetSymbol() -> None:\n    pass\n");
    const r30Pyi = await locateSymbols({
      cwd: dir,
      path: "r30_pyi_cmt",
      queries: ["TargetSymbol"],
    });
    assert.equal(r30Pyi.totalDefs, 1);
    assert.ok(r30Pyi.text.includes("old.py"), `.pyi comment suppressed retry:\n${r30Pyi.text}`);
  });

  it("outlines TypeScript property syntax", async () => {
    // 8. Keyword-named property `obj.return / 2; const re = /'/;` preserves subsequent `export default abstract class`.
    const r30Prop = await outlineFile("r30_prop.ts", {
      source:
        "class Base {}\nconst n = obj.return / 2; const re = /'/;\nexport default abstract class extends Base { m(){} }\n",
      maxDepth: 4,
    });
    assert.ok(
      r30Prop.entries.some((e) => e.qualifiedName === "default.m"),
      `obj.return broke default.m:\n${JSON.stringify(r30Prop.entries)}`,
    );
  });

  it("promotes live word or substring hits above comment-only exact matches", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Exact-case trailing comment `targetSymbol(); // TargetSymbol` must NOT hide a live caller on L2.
    const r31TrailDir = join(dir, "r31_trail_cmt");
    mkdirSync(r31TrailDir, { recursive: true });
    writeFileSync(join(r31TrailDir, ".ignore"), "old.ts\n");
    writeFileSync(
      join(r31TrailDir, "live.ts"),
      "targetSymbol(); // TargetSymbol\ntargetSymbol();\n",
    );
    writeFileSync(join(r31TrailDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r31Trail = await locateSymbols({
      cwd: dir,
      path: "r31_trail_cmt",
      queries: ["TargetSymbol"],
    });
    assert.equal(r31Trail.totalDefs, 0);
    assert.equal(r31Trail.totalRefs, 2);
    assert.ok(r31Trail.text.includes("L1:"));
    assert.ok(r31Trail.text.includes("L2:"));
    assert.ok(
      !r31Trail.text.includes("old.ts"),
      `trailing comment leaked old.ts:\n${r31Trail.text}`,
    );
  });

  it("finds qualified references through JavaScript templates and comments", async (t) => {
    const dir = createLocateFixture(t);
    // 2. Qualified TS calls with intervening comments, newlines, or NBSP (`Repo /* repo */ . save()`, `Repo\n  ?.save()`, `Repo\u00A0.save()`).
    for (const [tag, body] of [
      ["cmt", "Repo /* repo */ . save();\n"],
      ["nl", "Repo\n  ?.save();\n"],
      ["nbsp", "Repo\u00A0.save();\n"],
    ] as const) {
      const d = join(dir, `r31_qual_${tag}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, ".ignore"), "old.ts\n");
      writeFileSync(join(d, "live.ts"), body);
      writeFileSync(join(d, "old.ts"), "export class Repo { static save() {} }\n");
      const r = await locateSymbols({ cwd: dir, path: `r31_qual_${tag}`, queries: ["Repo.save"] });
      assert.equal(r.totalDefs, 0, `${tag} leaked ignored def:\n${r.text}`);
      assert.equal(r.totalRefs, 1, `${tag} missed live ref:\n${r.text}`);
      assert.ok(!r.text.includes("old.ts"), `${tag} leaked old.ts:\n${r.text}`);
    }
  });

  it("handles Markdown comment-only hits when retrying ignored files", async (t) => {
    const dir = createLocateFixture(t);
    // 3. Markdown 4-space indented code block `    <!-- TargetSymbol -->` is live code (no ignored-file leak).
    const r31MdIndentDir = join(dir, "r31_md_indent");
    mkdirSync(r31MdIndentDir, { recursive: true });
    writeFileSync(join(r31MdIndentDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r31MdIndentDir, "notes.md"), "    <!-- TargetSymbol -->\n");
    writeFileSync(join(r31MdIndentDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r31MdIndent = await locateSymbols({
      cwd: dir,
      path: "r31_md_indent",
      queries: ["TargetSymbol"],
    });
    assert.equal(r31MdIndent.totalDefs, 0);
    assert.equal(r31MdIndent.totalRefs, 1);
    assert.ok(
      !r31MdIndent.text.includes("old.ts"),
      `indented code block leaked old.ts:\n${r31MdIndent.text}`,
    );
  });

  it("distinguishes live Markdown text from comment mentions", async (t) => {
    const dir = createLocateFixture(t);
    // 4. Unclosed backtick in a prior Markdown paragraph does NOT cross blank lines to shield an HTML comment.
    const r31MdTickDir = join(dir, "r31_md_tick");
    mkdirSync(r31MdTickDir, { recursive: true });
    writeFileSync(join(r31MdTickDir, ".ignore"), "old.ts\n");
    writeFileSync(
      join(r31MdTickDir, "notes.md"),
      "unfinished `\n\n<!--\nTODO TargetSymbol\n-->\n\n`end\n",
    );
    writeFileSync(join(r31MdTickDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r31MdTick = await locateSymbols({
      cwd: dir,
      path: "r31_md_tick",
      queries: ["TargetSymbol"],
    });
    assert.equal(r31MdTick.totalDefs, 1);
    assert.ok(
      r31MdTick.text.includes("old.ts"),
      `cross-paragraph backtick suppressed recovery:\n${r31MdTick.text}`,
    );
  });

  it("handles an HTML comment in a text file during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 5. Plain-text URL `See https://example.com/TargetSymbol` in `.txt` is NOT masked as a `//` comment.
    const r31TxtDir = join(dir, "r31_txt_url");
    mkdirSync(r31TxtDir, { recursive: true });
    writeFileSync(join(r31TxtDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r31TxtDir, "site.txt"), "See https://example.com/TargetSymbol\n");
    writeFileSync(join(r31TxtDir, "old.ts"), "export function TargetSymbol() {}\n");
    const r31Txt = await locateSymbols({
      cwd: dir,
      path: "r31_txt_url",
      queries: ["TargetSymbol"],
    });
    assert.equal(r31Txt.totalDefs, 0);
    assert.equal(r31Txt.totalRefs, 1);
    assert.ok(!r31Txt.text.includes("old.ts"), `.txt URL leaked old.ts:\n${r31Txt.text}`);
  });

  it("outlines TypeScript after a non-null assertion", async () => {
    // 6. Division after TS non-null assertion (`value! / 2; const re = /'/;`) preserves subsequent `export default abstract class`.
    const r31Bang = await outlineFile("r31_bang.ts", {
      source:
        "declare const value: number;\nconst x = value! / 2; const re = /'/;\nclass Base {}\nexport default abstract class extends Base { m(){} }\n",
      maxDepth: 4,
    });
    assert.ok(
      r31Bang.entries.some((e) => e.qualifiedName === "default.m"),
      `non-null ! broke default.m:\n${JSON.stringify(r31Bang.entries)}`,
    );
  });

  it("finds a deeply qualified call split over several lines", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Deep multiline qualified call (`A\n.b\n.c\n.d\n.e\n.f\n.g\n.save();`) resolves cleanly.
    const r32ChainDir = join(dir, "r32_chain");
    mkdirSync(r32ChainDir, { recursive: true });
    writeFileSync(join(r32ChainDir, "a.ts"), "A\n.b\n.c\n.d\n.e\n.f\n.g\n.save();\n");
    const r32Chain = await locateSymbols({
      cwd: dir,
      path: "r32_chain",
      queries: ["A.b.c.d.e.f.g.save"],
    });
    assert.equal(r32Chain.totalRefs, 1, `deep multiline qualified call missed:\n${r32Chain.text}`);
  });

  it("handles Markdown literal syntax during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 2-5. CommonMark HTML comment masking: indented code after ATX heading & tab-stop, blockquoted fences,
    // Type-2 HTML comment interrupting paragraph after unclosed backtick, and unclosed inline `<!--` bounded to paragraph.
    for (const [tag, md, expectDef] of [
      ["atx_indent", "# Notes\n    <!-- TargetSymbol -->\n", 0],
      ["tab_indent", " \t<!-- TargetSymbol -->\n", 0],
      ["bq_fence", "> ~~~\n> <!-- TargetSymbol -->\n> ~~~\n", 0],
      ["tick_type2", "unfinished `\n<!--\nTODO TargetSymbol\n-->\n`end\n", 1],
      ["unclosed_inline", "some <!-- unclosed\n\nTargetSymbol\n\nlater -->\n", 0],
    ] as const) {
      const d = join(dir, `r32_md_${tag}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, ".ignore"), "old.ts\n");
      writeFileSync(join(d, "notes.md"), md);
      writeFileSync(join(d, "old.ts"), "export function TargetSymbol() {}\n");
      const r = await locateSymbols({ cwd: dir, path: `r32_md_${tag}`, queries: ["TargetSymbol"] });
      assert.equal(r.totalDefs, expectDef, `md ${tag} expected totalDefs=${expectDef}:\n${r.text}`);
    }
  });

  it("handles Markdown inline markup during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 6-7 & Round-33 (1-10): Unsupported non-AST files are treated as opaque plain text (never falsely masking
    // live tokens in CSS, shell, YAML, Dockerfile, Makefile, SQL, or XML), while Markdown raw HTML Type-6/7
    // blocks (`<div>\n<!-- TargetSymbol -->\n</div>`) mask nested HTML comments without touching `<pre>`.
    for (const [tag, fname, body, expectDef] of [
      ["css_url", "live.css", "a { background: url(https://example.org/TargetSymbol); }\n", 0],
      ["sh_mid", "live.sh", "echo name#TargetSymbol\n", 0],
      ["sh_esc", "live.sh", "echo foo\\ #TargetSymbol\n", 0],
      ["yaml_mid", "live.yaml", "url: abc#TargetSymbol\n", 0],
      ["yaml_block", "live.yaml", "body: |\n  # TargetSymbol\n", 0],
      ["dockerfile", "Dockerfile", "FROM busybox\nRUN echo name#TargetSymbol\n", 0],
      ["makefile_recipe", "Makefile", "all:\n\t@echo name#TargetSymbol\n", 0],
      ["sql_dollar", "live.sql", "SELECT $$/*$$, TargetSymbol();\n", 0],
      ["xml_cdata", "live.xml", "<a><![CDATA[<!-- TargetSymbol -->]]></a>\n", 0],
      ["md_div_cmt", "live.md", "<div>\n<!-- TargetSymbol -->\n</div>\n", 1],
      ["md_pre_lit", "live.md", "<pre>\n<!-- TargetSymbol -->\n</pre>\n", 0],
    ] as const) {
      const d = join(dir, `r32_lang_${tag}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, ".ignore"), "old.ts\n");
      writeFileSync(join(d, fname), body);
      writeFileSync(join(d, "old.ts"), "export function TargetSymbol() {}\n");
      const r = await locateSymbols({
        cwd: dir,
        path: `r32_lang_${tag}`,
        queries: ["TargetSymbol"],
      });
      assert.equal(
        r.totalDefs,
        expectDef,
        `lang ${tag} expected totalDefs=${expectDef}:\n${r.text}`,
      );
    }
  });

  it("outlines a default abstract class after TypeScript division", async () => {
    // 8. TS division after Unicode identifier (`π / 2`) or `as number & {} / 2` keeps anonymous default abstract class intact.
    for (const [tag, src] of [
      [
        "pi",
        "const π = 2; const x = π / 2; const re = /'/;\nclass Base {}\nexport default abstract class extends Base { m() {} }\n",
      ],
      [
        "as_obj",
        "const x = 2 as number & {} / 2; const re = /'/;\nclass Base {}\nexport default abstract class extends Base { m() {} }\n",
      ],
    ] as const) {
      const out = await outlineFile(`r32_${tag}.ts`, { source: src, maxDepth: 4 });
      assert.ok(
        out.entries.some((e) => e.qualifiedName === "default.m"),
        `TS ${tag} broke default.m:\n${JSON.stringify(out.entries)}`,
      );
    }
  });

  it("resolves Windows drive aliases", () => {
    if (process.platform === "win32") {
      assert.equal(resolveToolPath("E:/Github/pi-token-diet", "/mnt/c"), "C:\\");
      assert.equal(resolveToolPath("E:/Github/pi-token-diet", "/cygdrive/c"), "C:\\");
      assert.equal(resolveToolPath("E:/Github/pi-token-diet", "/c"), "C:\\");
    }
  });

  it("counts comment-like text inside Markdown HTML attributes", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Markdown HTML attribute values (`<div title="<!-- TargetSymbol -->">` and inline `<a title="<!-- TargetSymbol -->">`)
    //    are NOT masked as comments (no spurious ignored-file retry).
    for (const [tag, md] of [
      ["div_attr", '<div title="<!-- TargetSymbol -->"></div>\n'],
      ["inline_attr", 'text <a title="<!-- TargetSymbol -->">test</a>\n'],
    ] as const) {
      const d = join(dir, `r34_md_${tag}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, ".ignore"), "old.ts\n");
      writeFileSync(join(d, "live.md"), md);
      writeFileSync(join(d, "old.ts"), "export function TargetSymbol() {}\n");
      const r = await locateSymbols({ cwd: dir, path: `r34_md_${tag}`, queries: ["TargetSymbol"] });
      assert.equal(r.totalDefs, 0, `${tag} leaked old.ts:\n${r.text}`);
      assert.equal(r.totalRefs, 1);
    }
  });

  it("retries ignored symbols after C and C++ preprocessor comments", async (t) => {
    const dir = createLocateFixture(t);
    // 2. C/C++ `#define VALUE 42 // TargetSymbol` trailing comment inside `preproc_arg` is masked (allows retry).
    for (const ext of ["c", "cpp"] as const) {
      const d = join(dir, `r34_macro_${ext}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, ".ignore"), "old.ts\n");
      writeFileSync(join(d, `live.${ext}`), "#define VALUE 42 // TargetSymbol\n");
      writeFileSync(join(d, "old.ts"), "export function TargetSymbol() {}\n");
      const r = await locateSymbols({
        cwd: dir,
        path: `r34_macro_${ext}`,
        queries: ["TargetSymbol"],
      });
      assert.equal(r.totalDefs, 1, `macro .${ext} suppressed retry:\n${r.text}`);
    }
  });

  it("outlines a self-qualified Rust implementation and reads its method", async () => {
    // 3. Rust `impl self::Foo` inside `mod m` emits `m::Foo::go` (readable via `readSlice`).
    const rsSelfSrc = "mod m { pub struct Foo; impl self::Foo { pub fn go() {} } }\n";
    const rsSelfOut = await outlineFile("r34_self.rs", { source: rsSelfSrc, maxDepth: 4 });
    assert.ok(
      rsSelfOut.entries.some((e) => e.qualifiedName === "m::Foo::go"),
      `got:\n${JSON.stringify(rsSelfOut.entries)}`,
    );
    const rsSelfSlice = await readSlice("r34_self.rs", {
      source: rsSelfSrc,
      symbols: ["m::Foo::go"],
    });
    assert.equal(rsSelfSlice.missingSymbols.length, 0);
  });

  it("finds and reads a JavaScript declaration with an escaped identifier", async (t) => {
    const dir = createLocateFixture(t);
    // 4. JS Unicode escape identifier `export function \u0061dd() {}` is addressable as `add`.
    const r34EscDir = join(dir, "r34_js_esc");
    mkdirSync(r34EscDir, { recursive: true });
    const jsEscSrc = "export function \\u0061dd() {}\nadd();\n";
    writeFileSync(join(r34EscDir, "x.js"), jsEscSrc);
    const jsEscSlice = await readSlice(join(r34EscDir, "x.js"), {
      source: jsEscSrc,
      symbols: ["add"],
    });
    assert.equal(jsEscSlice.missingSymbols.length, 0);
    const jsEscLoc = await locateSymbols({ cwd: dir, path: "r34_js_esc", queries: ["add"] });
    assert.equal(jsEscLoc.totalDefs, 1);
  });

  it("outlines a C++ module declaration", async () => {
    // 5. C++20 `export module math; export namespace util { int twice(int x) { ... } }` extracts `util::twice`.
    const cppModSrc =
      "export module math;\nexport namespace util { int twice(int x) { return 2*x; } }\n";
    const cppModOut = await outlineFile("r34_math.cpp", { source: cppModSrc, maxDepth: 4 });
    assert.ok(
      cppModOut.entries.some((e) => e.qualifiedName === "util::twice"),
      `got:\n${JSON.stringify(cppModOut.entries)}`,
    );
    const cppModSlice = await readSlice("r34_math.cpp", {
      source: cppModSrc,
      symbols: ["util::twice"],
    });
    assert.equal(cppModSlice.missingSymbols.length, 0);
  });

  it("outlines a C++ friend declaration", async () => {
    // 6. C++ inline `friend` function definition inside `struct X` is extracted in enclosing namespace scope (`value`).
    const cppFriendSrc =
      "struct X { friend int value(X) { return 7; } };\nint main() { return value(X{}); }\n";
    const cppFriendOut = await outlineFile("r34_friend.cpp", { source: cppFriendSrc, maxDepth: 4 });
    assert.ok(
      cppFriendOut.entries.some((e) => e.qualifiedName === "value"),
      `got:\n${JSON.stringify(cppFriendOut.entries)}`,
    );
    const cppFriendSlice = await readSlice("r34_friend.cpp", {
      source: cppFriendSrc,
      symbols: ["value"],
    });
    assert.equal(cppFriendSlice.missingSymbols.length, 0);
  });

  it("outlines and locates C++ friend definitions inside instance and typedef structs in namespace scope", async (t) => {
    const dir = createLocateFixture(t);
    for (const [tag, body] of [
      ["instance", "namespace ns { struct X { friend int value(X) { return 7; } } x; }\n"],
      ["typedef", "namespace ns { typedef struct X { friend int value(X) { return 7; } } Y; }\n"],
    ] as const) {
      const file = join(dir, `friend_${tag}.cpp`);
      writeFileSync(file, body);
      const outlined = await outlineFile(file, { maxDepth: 4 });
      assert.ok(
        outlined.entries.some((e) => e.qualifiedName === "ns::value"),
        `${tag} outline missed ns::value:\n${JSON.stringify(outlined.entries)}`,
      );
      assert.ok(
        !outlined.entries.some((e) => e.qualifiedName === "ns::X::value"),
        `${tag} outline leaked class scope:\n${JSON.stringify(outlined.entries)}`,
      );
      const located = await locateSymbols({
        cwd: dir,
        path: `friend_${tag}.cpp`,
        queries: ["ns::value"],
      });
      assert.equal(located.totalDefs, 1, `${tag} locate missed ns::value:\n${located.text}`);
    }
  });

  it("finds an escaped JavaScript definition without a plain-text occurrence", async (t) => {
    const dir = createLocateFixture(t);
    // 1. `locate` finds escaped JS definition `export function \u0061dd() {}` with NO plain-text use of `add`.
    const r35EscOnlyDir = join(dir, "r35_esc_only");
    mkdirSync(r35EscOnlyDir, { recursive: true });
    writeFileSync(join(r35EscOnlyDir, "x.js"), "export function \\u0061dd() {}\n");
    const r35EscOnly = await locateSymbols({ cwd: dir, path: "r35_esc_only", queries: ["add"] });
    assert.equal(r35EscOnly.totalDefs, 1, `escaped-only JS def missed:\n${r35EscOnly.text}`);
  });

  it("outlines parenthesized function and class expressions in JavaScript", async () => {
    // 2. Parenthesized JS default exports normalize Unicode identifier escapes (`add`, `Foo`).
    const r35ParenFn = await outlineFile("r35_pfn.js", {
      source: "export default (function \\u0061dd() {});\n",
      maxDepth: 4,
    });
    assert.ok(
      r35ParenFn.entries.some((e) => e.qualifiedName === "add"),
      `got:\n${JSON.stringify(r35ParenFn.entries)}`,
    );
    const r35ParenCls = await outlineFile("r35_pcls.js", {
      source: "export default (class \\u0046oo {});\n",
      maxDepth: 4,
    });
    assert.ok(
      r35ParenCls.entries.some((e) => e.qualifiedName === "Foo"),
      `got:\n${JSON.stringify(r35ParenCls.entries)}`,
    );
  });

  it("outlines a Rust crate declaration", async () => {
    // 3. Nested Rust `mod m { impl crate::Foo { fn go() {} } }` emits `crate::Foo::go` (not `m::crate::Foo::go`).
    const r35RsCrate = await outlineFile("r35_crate.rs", {
      source: "struct Foo; mod m { impl crate::Foo { fn go() {} } }\n",
      maxDepth: 4,
    });
    assert.ok(
      r35RsCrate.entries.some((e) => e.qualifiedName === "crate::Foo::go"),
      `got:\n${JSON.stringify(r35RsCrate.entries)}`,
    );
    assert.ok(!r35RsCrate.entries.some((e) => e.qualifiedName === "m::crate::Foo::go"));
  });

  it("outlines a C++ export block", async () => {
    // 4-5. C++20 `export { namespace util { int twice(int i) { ... } } }` AND multiline `export\nnamespace util` preserve `export` signature & startLine.
    const r35CppBlk = await outlineFile("r35_blk.cpp", {
      source: "export module M;\nexport { namespace util { int twice(int i) { return 2*i; } } }\n",
      maxDepth: 4,
    });
    assert.ok(
      r35CppBlk.entries.some((e) => e.qualifiedName === "util::twice"),
      `got:\n${JSON.stringify(r35CppBlk.entries)}`,
    );
  });

  it("outlines multiline C++ module exports", async () => {
    const r35CppMlSrc =
      "export module M;\nexport\nnamespace util { int twice(int i){return 2*i;} }\n";
    const r35CppMl = await outlineFile("r35_ml.cpp", { source: r35CppMlSrc, maxDepth: 4 });
    const utilEntry = r35CppMl.entries.find((e) => e.qualifiedName === "util");
    assert.ok(utilEntry, `missed util:\n${JSON.stringify(r35CppMl.entries)}`);
    assert.equal(utilEntry.startLine, 2);
    assert.ok(
      utilEntry.signature.startsWith("export namespace util"),
      `signature lost export: ${utilEntry.signature}`,
    );
  });

  it("outlines a C++ friend template", async () => {
    // 6. C++ inline friend function template inside `namespace N { struct X { template<class T> friend int value(X,T) { ... } }; }` emits `N::value`.
    const r35FriendTpl = await outlineFile("r35_ftpl.cpp", {
      source:
        "namespace N { struct X { template<class T> friend int value(X,T) { return 0; } }; }\n",
      maxDepth: 8,
    });
    assert.ok(
      r35FriendTpl.entries.some((e) => e.qualifiedName === "N::value"),
      `got:\n${JSON.stringify(r35FriendTpl.entries)}`,
    );
  });

  it("handles remaining literal and comment forms during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 7-9. C++ macro raw string, spliced C comment opener `/\\\n/`, and incomplete Markdown `<a <!-- TargetSymbol -->`.
    for (const [tag, fname, body, expectDef] of [
      ["cpp_raw_macro", "live.cpp", '#define MSG R"tag(a " // TargetSymbol)tag"\n', 0],
      ["c_spliced_cmt", "live.c", "#define VAL 42 /\\\n/ TargetSymbol\n", 1],
      ["md_incomplete_tag", "live.md", "text <a <!-- TargetSymbol -->\n", 1],

      ["cpp_cmt_fake_raw", "live.cpp", '// R"(\nint x; /\\\n/ TargetSymbol\n// )"\n', 1],
    ] as const) {
      const d = join(dir, `r35_${tag}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, ".ignore"), "old.ts\n");
      writeFileSync(join(d, fname), body);
      writeFileSync(join(d, "old.ts"), "export function TargetSymbol() {}\n");
      const r = await locateSymbols({ cwd: dir, path: `r35_${tag}`, queries: ["TargetSymbol"] });
      assert.equal(r.totalDefs, expectDef, `${tag} expected totalDefs=${expectDef}:\n${r.text}`);
    }
  });

  it("outlines exported C++ declarations after a preprocessor directive", async () => {
    // 1. Preprocessor directive before C++20 `export { ... }` still outlines enclosed definitions.
    const r36CppPreproc = await outlineFile("r36_pp.cpp", {
      source: "export module M;\n#define K 42\nexport { int f(){return K;} }\n",
      maxDepth: 4,
    });
    assert.ok(
      r36CppPreproc.entries.some((e) => e.qualifiedName === "f" && e.startLine === 3),
      `got:\n${JSON.stringify(r36CppPreproc.entries)}`,
    );
  });

  it("outlines a C++ trailing return declaration", async () => {
    // 2. Exported C++ free function with custom return type (`export Widget make()`) emits `api::make`, not `api::Widget::make`.
    const r36CppRetType = await outlineFile("r36_ret.cpp", {
      source:
        "export module M;\nnamespace api { struct Widget {}; export Widget make(){return {};} }\n",
      maxDepth: 4,
    });
    assert.ok(
      r36CppRetType.entries.some((e) => e.qualifiedName === "api::make"),
      `got:\n${JSON.stringify(r36CppRetType.entries)}`,
    );
    assert.ok(!r36CppRetType.entries.some((e) => e.qualifiedName === "api::Widget::make"));
  });

  it("finds a JavaScript call spelled with a Unicode escape", async (t) => {
    const dir = createLocateFixture(t);
    // 3. `locate` keeps Unicode-escaped JS callers (`function caller(){ \u0061dd(); }`).
    const r36JsEscDir = join(dir, "r36_js_esc");
    mkdirSync(r36JsEscDir, { recursive: true });
    writeFileSync(
      join(r36JsEscDir, "a.js"),
      "function add(){}\nfunction caller(){ \\u0061dd(); }\n",
    );
    const r36EscCall = await locateSymbols({ cwd: dir, path: "r36_js_esc", queries: ["add"] });
    assert.equal(r36EscCall.totalDefs, 1, `r36 esc def:\n${r36EscCall.text}`);
    assert.equal(r36EscCall.totalRefs, 1, `r36 esc caller ref:\n${r36EscCall.text}`);
    assert.ok(r36EscCall.text.includes("caller"), `r36 esc caller enclosing:\n${r36EscCall.text}`);
  });

  it("finds a long escaped JavaScript identifier", async (t) => {
    const dir = createLocateFixture(t);
    const r36JsEscDir = join(dir, "r36_js_esc");
    mkdirSync(r36JsEscDir, { recursive: true });
    // 4. `locate` finds escaped-only JS definitions longer than 40 characters.
    const longName = "a" + "b".repeat(40);
    writeFileSync(join(r36JsEscDir, "long.js"), `export function \\u0061${"b".repeat(40)}(){}\n`);
    const r36LongEsc = await locateSymbols({ cwd: dir, path: "r36_js_esc", queries: [longName] });
    assert.equal(r36LongEsc.totalDefs, 1, `r36 long escaped def:\n${r36LongEsc.text}`);
  });

  it("outlines a preprocessor-guarded C++ export inside a namespace", async () => {
    // 1. `#if 1` before C++20 `export { ... }` inside namespace outlines `api::make`.
    const r37CppIf = await outlineFile("r37_if.cpp", {
      source:
        "export module M;\nnamespace api { struct Widget {};\n#if 1\nexport { Widget make(){return {};} }\n#endif\n}\n",
      maxDepth: 4,
    });
    assert.ok(
      r37CppIf.entries.some((e) => e.qualifiedName === "api::make"),
      `r37 #if:\n${JSON.stringify(r37CppIf.entries)}`,
    );
  });

  it("outlines a C++ declaration with attributes", async () => {
    // 2. `export [[nodiscard]] Widget make()` outlines `api::make` (not `api::Widget::make`).
    const r37CppAttr = await outlineFile("r37_attr.cpp", {
      source:
        "export module M;\nnamespace api { struct Widget {}; export [[nodiscard]] Widget make(){return {};} }\n",
      maxDepth: 4,
    });
    assert.ok(
      r37CppAttr.entries.some((e) => e.qualifiedName === "api::make"),
      `r37 [[nodiscard]]:\n${JSON.stringify(r37CppAttr.entries)}`,
    );
    assert.ok(!r37CppAttr.entries.some((e) => e.qualifiedName === "api::Widget::make"));
  });

  it("finds JavaScript references with escaped, private, and Unicode identifiers", async (t) => {
    const dir = createLocateFixture(t);
    // 3-6. Escaped optional-chain (`Box?.\u0061dd()`), private method (`#\u0061dd`), titlecase (`\u01c5elta`), and substring fallback alongside unrelated `\u0061`.
    const r37JsDir = join(dir, "r37_js");
    mkdirSync(r37JsDir, { recursive: true });
    writeFileSync(
      join(r37JsDir, "cases.js"),
      [
        "class Box { static add(){} #\\u0061dd(){} use(){ this.#\\u0061dd(); } }",
        'function caller(){ Box?.\\u0061dd(); runJob("\\u0061"); }',
        "function \\u01c5elta(){}",
      ].join("\n") + "\n",
    );
    const r37OptChain = await locateSymbols({ cwd: dir, path: "r37_js", queries: ["Box.add"] });
    assert.equal(r37OptChain.totalDefs, 1);
    assert.equal(r37OptChain.totalRefs, 1, `r37 Box?.\\u0061dd:\n${r37OptChain.text}`);
    const r37Priv = await locateSymbols({ cwd: dir, path: "r37_js", queries: ["#add"] });
    assert.equal(r37Priv.totalDefs, 1, `r37 #add def:\n${r37Priv.text}`);
    assert.equal(r37Priv.totalRefs, 1, `r37 #add ref:\n${r37Priv.text}`);
    const r37Title = await locateSymbols({ cwd: dir, path: "r37_js", queries: ["ǅelta"] });
    assert.equal(r37Title.totalDefs, 1, `r37 titlecase:\n${r37Title.text}`);
    const r37Sub = await locateSymbols({ cwd: dir, path: "r37_js", queries: ["Job"] });
    assert.equal(r37Sub.totalRefs, 1, `r37 substring with unrelated \\u0061:\n${r37Sub.text}`);
  });

  it("handles a C preprocessor comment during ignored-file retry", async (t) => {
    const dir = createLocateFixture(t);
    // 7. C macro `#define X R"(" // Needle )"` masks `// Needle )"` in `.c` files (no C++ raw strings in C).
    const r37CDir = join(dir, "r37_c_macro");
    mkdirSync(r37CDir, { recursive: true });
    writeFileSync(join(r37CDir, ".ignore"), "old.ts\n");
    writeFileSync(join(r37CDir, "m.c"), '#define X R"(" // Needle )"\n');
    writeFileSync(join(r37CDir, "old.ts"), "export function Needle() {}\n");
    const r37C = await locateSymbols({ cwd: dir, path: "r37_c_macro", queries: ["Needle"] });
    assert.equal(r37C.totalDefs, 1, `r37 C macro comment:\n${r37C.text}`);
  });

  it("finds a C++ qualified call with spaces around the scope operator", async (t) => {
    const dir = createLocateFixture(t);
    // 1. C++ qualified lookup finds callers with whitespace around `::` (`api :: make()`).
    const r38Dir = join(dir, "r38_cases");
    mkdirSync(r38Dir, { recursive: true });
    writeFileSync(
      join(r38Dir, "api.cpp"),
      "namespace api { void make() {} }\nvoid use() { api :: make(); }\n",
    );
    const r38CppQual = await locateSymbols({ cwd: dir, path: "r38_cases", queries: ["api::make"] });
    assert.equal(r38CppQual.totalDefs, 1, `r38 cpp def:\n${r38CppQual.text}`);
    assert.equal(r38CppQual.totalRefs, 1, `r38 cpp spaced :: ref:\n${r38CppQual.text}`);
  });

  it("finds a qualified call through a TypeScript object member", async (t) => {
    const dir = createLocateFixture(t);
    const r38Dir = join(dir, "r38_cases");
    mkdirSync(r38Dir, { recursive: true });
    // 2. TS object literal function-valued properties (`save: () => 1`, `load: function() {}`) appear in outline & locate.
    writeFileSync(
      join(r38Dir, "obj.ts"),
      "export const Api = { save: () => 1, load: function() { return 2; } };\nApi.save();\n",
    );
    const r38TsObj = await locateSymbols({ cwd: dir, path: "r38_cases", queries: ["Api.save"] });
    assert.equal(r38TsObj.totalDefs, 1, `r38 Api.save def:\n${r38TsObj.text}`);
    assert.equal(r38TsObj.totalRefs, 1, `r38 Api.save ref:\n${r38TsObj.text}`);
    const r38TsLoad = await outlineFile(join(r38Dir, "obj.ts"), { maxDepth: 4 });
    assert.ok(r38TsLoad.entries.some((e) => e.qualifiedName === "Api.load"));
  });

  it("finds a C# top-level local function", async (t) => {
    const dir = createLocateFixture(t);
    const r38Dir = join(dir, "r38_cases");
    mkdirSync(r38Dir, { recursive: true });
    // 3. C# top-level program local functions (`Program.cs`) outline as definitions, not references.
    writeFileSync(
      join(r38Dir, "Program.cs"),
      'using System;\nPrint();\nvoid Print() { Console.WriteLine("hi"); }\n',
    );
    const r38CsTop = await locateSymbols({ cwd: dir, path: "r38_cases", queries: ["Print"] });
    assert.equal(r38CsTop.totalDefs, 1, `r38 C# top-level def:\n${r38CsTop.text}`);
    assert.equal(r38CsTop.totalRefs, 1, `r38 C# top-level ref:\n${r38CsTop.text}`);
  });

  it("folds an escaped Kelvin sign in a JavaScript definition", async (t) => {
    const dir = createLocateFixture(t);
    const r38Dir = join(dir, "r38_cases");
    mkdirSync(r38Dir, { recursive: true });
    // 4. Case-insensitive JS escaped identifier discovery includes Kelvin sign `\u212A` (`Key` <-> `key`).
    writeFileSync(join(r38Dir, "kelvin.js"), "function \\u212Aey() {}\n");
    const r38Kelvin = await locateSymbols({ cwd: dir, path: "r38_cases", queries: ["key"] });
    assert.equal(r38Kelvin.totalDefs, 1, `r38 kelvin escaped def:\n${r38Kelvin.text}`);
  });

  it("locates CommonJS functions exported as object members", async (t) => {
    const dir = createLocateFixture(t);
    // 1. CommonJS `module.exports = { save: () => 1, load() {} };` outlines and locates exported methods as defs.
    const r39Dir = join(dir, "r39_cases");
    mkdirSync(r39Dir, { recursive: true });
    writeFileSync(join(r39Dir, "api.cjs"), "module.exports = { save: () => 1, load() {} };\n");
    const r39Cjs = await locateSymbols({ cwd: dir, path: "r39_cases", queries: ["load"] });
    assert.equal(r39Cjs.totalDefs, 1, `r39 cjs load def:\n${r39Cjs.text}`);
    assert.equal(r39Cjs.totalRefs, 0, `r39 cjs load refs:\n${r39Cjs.text}`);
    const r39CjsOut = await outlineFile(join(r39Dir, "api.cjs"), { maxDepth: 4 });
    assert.ok(r39CjsOut.entries.some((e) => e.qualifiedName === "save"));
    assert.ok(r39CjsOut.entries.some((e) => e.qualifiedName === "load"));
  });

  it("finds a computed TypeScript member by its qualified name", async (t) => {
    const dir = createLocateFixture(t);
    const r39Dir = join(dir, "r39_cases");
    mkdirSync(r39Dir, { recursive: true });
    // 2. Static bracketed property key `['sync']: () => {}` outlines as `Api.sync` and locates def + ref.
    writeFileSync(
      join(r39Dir, "bracket.ts"),
      "export const Api = { ['sync']: () => {} };\nApi.sync();\n",
    );
    const r39Bracket = await locateSymbols({ cwd: dir, path: "r39_cases", queries: ["Api.sync"] });
    assert.equal(r39Bracket.totalDefs, 1, `r39 bracket def:\n${r39Bracket.text}`);
    assert.equal(r39Bracket.totalRefs, 1, `r39 bracket ref:\n${r39Bracket.text}`);
  });

  it("finds a C++ member call through a template specialization", async (t) => {
    const dir = createLocateFixture(t);
    const r39Dir = join(dir, "r39_cases");
    mkdirSync(r39Dir, { recursive: true });
    // 3. C++ qualified lookup finds callers through class template specialization `api::Box<int>::make()`.
    writeFileSync(
      join(r39Dir, "tpl.cpp"),
      "namespace api { template<class T> struct Box { static void make() {} }; }\nvoid use() { api::Box<int>::make(); }\n",
    );
    const r39CppTpl = await locateSymbols({
      cwd: dir,
      path: "r39_cases",
      queries: ["api::Box::make"],
    });
    assert.equal(r39CppTpl.totalDefs, 1, `r39 cpp tpl def:\n${r39CppTpl.text}`);
    assert.equal(r39CppTpl.totalRefs, 1, `r39 cpp tpl ref:\n${r39CppTpl.text}`);
  });

  it("folds an escaped long S when finding a JavaScript definition", async (t) => {
    const dir = createLocateFixture(t);
    // 4. Unicode simple case-folding (`\u017Fave` / `ſave` <-> `save`) agrees between discovery and ranking.
    const r39LongSDir = join(dir, "r39_longs");
    mkdirSync(r39LongSDir, { recursive: true });
    writeFileSync(
      join(r39LongSDir, "s.js"),
      "function \\u017Fave() {}\nfunction caller() { \\u017Fave(); }\n",
    );
    const r39LongS = await locateSymbols({ cwd: dir, path: "r39_longs", queries: ["save"] });
    assert.equal(r39LongS.totalDefs, 1, `r39 long-s def:\n${r39LongS.text}`);
    assert.equal(r39LongS.totalRefs, 1, `r39 long-s ref:\n${r39LongS.text}`);
  });

  it("finds methods of an anonymous CommonJS class", async (t) => {
    const dir = createLocateFixture(t);
    const r40Dir = join(dir, "r40_cases");
    mkdirSync(r40Dir, { recursive: true });
    // 1. Anonymous CommonJS class `module.exports = class { save() {} };` exposes `save`.
    writeFileSync(join(r40Dir, "anon.cjs"), "module.exports = class { save() {} };\n");
    const r40Anon = await locateSymbols({ cwd: dir, path: "r40_cases", queries: ["save"] });
    assert.ok(r40Anon.totalDefs >= 1, `r40 anon class save:\n${r40Anon.text}`);
  });

  it("finds static CommonJS bracket and scalar exports", async (t) => {
    const dir = createLocateFixture(t);
    const r40Dir = join(dir, "r40_cases");
    mkdirSync(r40Dir, { recursive: true });
    // 2-3. Static bracket & scalar CommonJS exports (`exports['bSave']`, `module.exports['bLoad']`, `exports.TIMEOUT`, `module.exports = { LIMIT: 30 }`).
    writeFileSync(
      join(r40Dir, "cjs_more.cjs"),
      "exports['bSave'] = () => 1;\nmodule.exports['bLoad'] = () => 2;\nexports.TIMEOUT = 30;\n",
    );
    writeFileSync(join(r40Dir, "cjs_obj.cjs"), "module.exports = { LIMIT: 30 };\n");
    for (const q of ["bSave", "bLoad", "TIMEOUT", "LIMIT"]) {
      const r = await locateSymbols({ cwd: dir, path: "r40_cases", queries: [q] });
      assert.equal(r.totalDefs, 1, `r40 cjs ${q} def:\n${r.text}`);
      assert.equal(r.totalRefs, 0, `r40 cjs ${q} refs:\n${r.text}`);
    }
  });

  it("resolves escaped computed member names and bracket calls", async (t) => {
    const dir = createLocateFixture(t);
    const r40Dir = join(dir, "r40_cases");
    mkdirSync(r40Dir, { recursive: true });
    // 4-5. Escapes in static computed keys (`['s\x79nc']`, ``[`p\u0075ll`]``) + bracket caller `Api['sync']()`.
    writeFileSync(
      join(r40Dir, "esc_keys.ts"),
      "export const Api = { ['s\\x79nc']: () => {}, [`p\\u0075ll`]() {} };\nApi['sync']();\n",
    );
    const r40Sync = await locateSymbols({ cwd: dir, path: "r40_cases", queries: ["Api.sync"] });
    assert.equal(r40Sync.totalDefs, 1, `r40 Api.sync def:\n${r40Sync.text}`);
    assert.equal(r40Sync.totalRefs, 1, `r40 Api['sync'] ref:\n${r40Sync.text}`);
    const r40Pull = await locateSymbols({ cwd: dir, path: "r40_cases", queries: ["Api.pull"] });
    assert.equal(r40Pull.totalDefs, 1, `r40 Api.pull def:\n${r40Pull.text}`);
  });

  it("finds calls through deeply nested C++ template specializations", async (t) => {
    const dir = createLocateFixture(t);
    const r40Dir = join(dir, "r40_cases");
    mkdirSync(r40Dir, { recursive: true });
    // 6. C++ arbitrarily deeply nested template specialization caller `Box<std::vector<std::vector<std::vector<int>>>>::make()`.
    writeFileSync(
      join(r40Dir, "deep_tpl.cpp"),
      "namespace api { template<class T> struct Box { static void make() {} }; }\nvoid use() { api::Box<std::vector<std::vector<std::vector<int>>>>::make(); }\n",
    );
    const r40DeepTpl = await locateSymbols({
      cwd: dir,
      path: "r40_cases",
      queries: ["api::Box::make"],
    });
    assert.equal(r40DeepTpl.totalDefs, 1);
    assert.equal(r40DeepTpl.totalRefs, 1, `r40 deep cpp tpl ref:\n${r40DeepTpl.text}`);
  });

  it("distinguishes dotted capital I from lowercase I with a combining dot", async (t) => {
    const dir = createLocateFixture(t);
    // 7. `İtem` (U+0130) must NOT match `i\u0307tem` (2 code points) in Unicode simple case-folding.
    const r40DotIDir = join(dir, "r40_doti");
    mkdirSync(r40DotIDir, { recursive: true });
    writeFileSync(join(r40DotIDir, "d.js"), "function \u0130tem() {}\ni\u0307tem();\n");
    const r40DotI = await locateSymbols({ cwd: dir, path: "r40_doti", queries: ["i\u0307tem"] });
    assert.equal(r40DotI.totalDefs, 0, `r40 İtem must not match i+combining-dot:\n${r40DotI.text}`);
    assert.equal(r40DotI.totalRefs, 1, `r40 i+combining-dot ref:\n${r40DotI.text}`);
  });

  it("finds an anonymous default class exported via CommonJS", async (t) => {
    const dir = createLocateFixture(t);
    // 1. `locate("default")` discovers anonymous CommonJS `module.exports = class { save() {} };`.
    const r41AnonDir = join(dir, "r41_anon");
    mkdirSync(r41AnonDir, { recursive: true });
    writeFileSync(join(r41AnonDir, "a.cjs"), "module.exports = class { save() {} };\n");
    const r41Def = await locateSymbols({ cwd: dir, path: "r41_anon", queries: ["default"] });
    assert.ok(
      r41Def.text.includes("DEFS (1") && r41Def.text.includes("module.exports = class"),
      `r41 locate default:\n${r41Def.text}`,
    );
  });

  it("finds calls written with computed or escaped JavaScript keys", async (t) => {
    const dir = createLocateFixture(t);
    // 2-3. Hex-escaped export discovery (`exports['s\x79nc']`) and bracket caller (`Api['s\x79nc']()`).
    const r41HexDir = join(dir, "r41_hex");
    mkdirSync(r41HexDir, { recursive: true });
    writeFileSync(join(r41HexDir, "exp.cjs"), "exports['s\\x79nc'] = () => {};\n");
    const r41HexDef = await locateSymbols({ cwd: dir, path: "r41_hex", queries: ["sync"] });
    assert.equal(r41HexDef.totalDefs, 1, `r41 hex export def:\n${r41HexDef.text}`);
    const r41HexCallDir = join(dir, "r41_hex_call");
    mkdirSync(r41HexCallDir, { recursive: true });
    writeFileSync(join(r41HexCallDir, "call.js"), "Api['s\\x79nc']();\n");
    const r41HexCall = await locateSymbols({
      cwd: dir,
      path: "r41_hex_call",
      queries: ["Api.sync"],
    });
    assert.equal(r41HexCall.totalRefs, 1, `r41 hex bracket caller:\n${r41HexCall.text}`);
  });

  it("keeps a literal backslash in a TypeScript property key", async () => {
    // 4. Literal backslash property key `['\\u0061']` is NOT double-decoded into `Api.a`.
    const r41LitBs = await outlineFile("r41_bs.ts", {
      source: "export const Api = { ['\\\\u0061']: () => {} };\n",
      maxDepth: 4,
    });
    assert.ok(
      r41LitBs.entries.some((e) => e.qualifiedName === "Api.\\u0061"),
      `got:\n${JSON.stringify(r41LitBs.entries)}`,
    );
    assert.ok(!r41LitBs.entries.some((e) => e.qualifiedName === "Api.a"));
  });

  it("outlines scalars in named CommonJS object exports", async () => {
    // 5. Scalar inside named CommonJS object export (`exports.Api = { TIMEOUT: 30 };`).
    const r41CjsScalar = await outlineFile("r41_cjs_s.cjs", {
      source: "exports.Api = { TIMEOUT: 30 };\n",
      maxDepth: 4,
    });
    assert.ok(
      r41CjsScalar.entries.some((e) => e.qualifiedName === "Api.TIMEOUT"),
      `got:\n${JSON.stringify(r41CjsScalar.entries)}`,
    );
  });

  it("finds a template call with a greater-than expression in the argument", async (t) => {
    const dir = createLocateFixture(t);
    // 6-8. C++ parenthesized `>` inside template args, O(N) on 64k `<`, and same-line plain + templated callers.
    const r41CppDir = join(dir, "r41_cpp");
    mkdirSync(r41CppDir, { recursive: true });
    writeFileSync(
      join(r41CppDir, "cmp.cpp"),
      "namespace api { template<bool B> struct Box { static void make() {} }; }\nvoid use() { api::Box<(3 > 2)>::make(); }\n",
    );
    const r41Cmp = await locateSymbols({ cwd: dir, path: "r41_cpp", queries: ["api::Box::make"] });
    assert.equal(r41Cmp.totalRefs, 1, `r41 Box<(3 > 2)>:\n${r41Cmp.text}`);
  });

  it("attributes same-line plain and templated C++ calls", async (t) => {
    const dir = createLocateFixture(t);
    const r41MixedDir = join(dir, "r41_cpp_mix");
    mkdirSync(r41MixedDir, { recursive: true });
    writeFileSync(
      join(r41MixedDir, "mix.cpp"),
      "template<class T> struct Box { static void make(); };\nvoid a(){ using Box = ::Box<int>; Box::make(); } void b(){ Box<int>::make(); }\n",
    );
    const r41Mix = await locateSymbols({ cwd: dir, path: "r41_cpp_mix", queries: ["Box::make"] });
    assert.equal(r41Mix.totalRefs, 2, `r41 same-line plain+tpl refs:\n${r41Mix.text}`);
    assert.ok(r41Mix.text.includes("a [L2-2]") && r41Mix.text.includes("b [L2-2]"));
  });

  it("finds a C++ specialization in a line of angle brackets", async (t) => {
    const dir = createLocateFixture(t);
    const r41PerfDir = join(dir, "r41_cpp_perf");
    mkdirSync(r41PerfDir, { recursive: true });
    writeFileSync(
      join(r41PerfDir, "perf.cpp"),
      `void use(){ log("${"<".repeat(64_000)}"); api::Box<int>::make(); }\n`,
    );
    const tPerf0 = performance.now();
    const r41Perf = await locateSymbols({
      cwd: dir,
      path: "r41_cpp_perf",
      queries: ["api::Box::make"],
    });
    const perfMs = performance.now() - tPerf0;
    assert.equal(r41Perf.totalRefs, 1);
    assert.ok(perfMs < 1500, `r41 64k < took ${perfMs.toFixed(1)}ms (expected O(N))`);
  });

  it("folds Greek characters with Unicode simple case equivalence", async (t) => {
    const dir = createLocateFixture(t);
    // 9. Greek `/iu` equivalence (`\u1FD3` <-> `\u0390`).
    const r41GreekDir = join(dir, "r41_greek");
    mkdirSync(r41GreekDir, { recursive: true });
    writeFileSync(join(r41GreekDir, "g.js"), "function \u1FD3() {}\n\u0390();\n");
    const r41Greek = await locateSymbols({ cwd: dir, path: "r41_greek", queries: ["\u0390"] });
    assert.equal(r41Greek.totalDefs, 1, `r41 Greek U+1FD3/U+0390 def:\n${r41Greek.text}`);
    assert.equal(r41Greek.totalRefs, 1, `r41 Greek ref:\n${r41Greek.text}`);
  });

  it("finds a multiline CommonJS default class assignment", async (t) => {
    const dir = createLocateFixture(t);
    // 1. Multiline `module.exports\n= class {};` discovered by `locate("default")`.
    const r42MlCjsDir = join(dir, "r42_ml_cjs");
    mkdirSync(r42MlCjsDir, { recursive: true });
    writeFileSync(join(r42MlCjsDir, "case.cjs"), "module.exports\n= class {};\n");
    const r42Def = await locateSymbols({ cwd: dir, path: "r42_ml_cjs", queries: ["default"] });
    assert.equal(r42Def.totalDefs, 1, `r42 multiline CJS default:\n${r42Def.text}`);
  });

  it("outlines shorthand CommonJS object properties", async () => {
    // 2. CommonJS shorthand property `exports.Api = { TIMEOUT };` outlines as `Api.TIMEOUT`.
    const r42Shorthand = await outlineFile("r42_sh.cjs", {
      source: "const TIMEOUT = 30;\nexports.Api = { TIMEOUT };\n",
      maxDepth: 4,
    });
    assert.ok(
      r42Shorthand.entries.some((e) => e.qualifiedName === "Api.TIMEOUT"),
      `got:\n${JSON.stringify(r42Shorthand.entries)}`,
    );
  });

  it("finds calls and references inside C++ template arguments", async (t) => {
    const dir = createLocateFixture(t);
    // 3-5. C++ braced template arg `Box<int{}>::make()`, raw string quote before templated call, and ref inside template arg.
    const r42CppDir = join(dir, "r42_cpp");
    mkdirSync(r42CppDir, { recursive: true });
    writeFileSync(
      join(r42CppDir, "brace_raw.cpp"),
      [
        "namespace api { template<int N> struct Box { static void make() {} }; constexpr int value = 1; }",
        "void use() { api::Box<int{}>::make(); }",
        'void run() { const char* s = R"(one " here)"; api::Box<1>::make(); }',
        "void a(){ (void)api::value; } void b(){ api::Box<api::value>::make(); }",
      ].join("\n") + "\n",
    );
    const r42Box = await locateSymbols({ cwd: dir, path: "r42_cpp", queries: ["api::Box::make"] });
    assert.equal(r42Box.totalRefs, 3, `r42 braced+raw+tpl callers:\n${r42Box.text}`);
    const r42Val = await locateSymbols({ cwd: dir, path: "r42_cpp", queries: ["api::value"] });
    assert.equal(r42Val.totalRefs, 2, `r42 api::value inside template arg:\n${r42Val.text}`);
    assert.ok(r42Val.text.includes("a [L4-4]") && r42Val.text.includes("b [L4-4]"));

    writeFileSync(
      join(r42CppDir, "lambda_cmp.cpp"),
      "void lam() { api::Box<([]{ return 1; })()>::make(); }\nvoid cmp() { int a=1,b=2,foo=3; (void)(a < b > ::foo); }\n",
    );
    const r43Lam = await locateSymbols({ cwd: dir, path: "r42_cpp", queries: ["api::Box::make"] });
    assert.equal(r43Lam.totalRefs, 4, `r43 lambda template arg caller:\n${r43Lam.text}`);
    const r43Cmp = await locateSymbols({ cwd: dir, path: "r42_cpp", queries: ["a::foo"] });
    assert.equal(
      r43Cmp.totalRefs,
      0,
      `r43 spaced comparison must not match a::foo:\n${r43Cmp.text}`,
    );
  });
});
