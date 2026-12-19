import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  locateForTest as locateSymbols,
  type TestLocateOptions as LocateOptions,
} from "./code-map.testing.ts";
import { buildScanPlan } from "./locate/scan-plan.ts";
import { scanWithNode } from "./locate/scan-node.ts";
import { scanCandidates } from "./locate/scan-rg.ts";

const bundledRg = join(
  homedir(),
  ".pi",
  "agent",
  "bin",
  process.platform === "win32" ? "rg.exe" : "rg",
);
const rg = ["rg", bundledRg].find(
  (bin) =>
    childProcess.spawnSync(bin, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0,
);

it("reports a partial scan when only 200 matching lines per file can be returned", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-match-cap-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "capped.txt"), "CappedNeedle\n".repeat(201));

  const result = await locateSymbols({
    cwd,
    queries: ["CappedNeedle"],
    include: "refs",
    maxRefsPerQuery: 1,
  });
  assert.equal(result.totalRefs, 200);
  assert.equal(result.truncated, true);
  assert.match(result.text, /partial scan: per-file\/scan match cap reached/);

  const defsOptions = { cwd, queries: ["CappedNeedle"], include: "defs" } as const;
  const defsOnly = await locateSymbols(defsOptions);
  assert.equal(defsOnly.truncated, true);
  assert.match(defsOnly.text, /partial scan: per-file\/scan match cap reached/);
  if (rg) assert.deepEqual(locateWithoutRipgrep(defsOptions), defsOnly);
});

it("rejects when aborted after the ripgrep scan has started", async (t) => {
  if (!rg) {
    t.skip("requires a ripgrep child process");
    return;
  }

  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-scan-abort-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "sample.js"), "StopScan();\n");
  const controller = new AbortController();
  const spawn = childProcess.spawn;
  const probe = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    child.once("spawn", () => controller.abort());
    return child;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      locateSymbols({ cwd, queries: ["StopScan"], signal: controller.signal }),
      /Operation aborted/,
    );
    assert.equal(controller.signal.aborted, true);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

it("includes ignored files only for unresolved queries in a scoped lookup", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-ignore-retry-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const scoped = join(cwd, "src");
  mkdirSync(scoped);
  writeFileSync(join(scoped, ".ignore"), "hidden.js\n");
  writeFileSync(join(scoped, "visible.js"), "FoundVisible();\n");
  writeFileSync(join(scoped, "hidden.js"), "FoundVisible();\nFoundIgnored();\n");

  const result = await locateSymbols({
    cwd,
    path: "src",
    queries: ["FoundVisible", "FoundIgnored"],
    include: "refs",
  });
  assert.equal(
    result.text,
    [
      "=== locate: FoundVisible ===",
      "REFS (1 in 1 file):",
      "  src/visible.js :: (top-level)",
      "    L1: FoundVisible();",
      "",
      "=== locate: FoundIgnored ===",
      "REFS (1 in 1 file):",
      "  src/hidden.js :: (top-level)",
      "    L2: FoundIgnored();",
    ].join("\n"),
  );
});

it("reports no matches when ripgrep skips an unreadable file", async (t) => {
  if (!rg) {
    t.skip("requires ripgrep");
    return;
  }

  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-unreadable-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "readable.js"), "Visible();\n");
  const unreadable = join(cwd, "unreadable.js");
  writeFileSync(unreadable, "Hidden();\n");
  if (process.platform === "win32") {
    // S-1-1-0 is Everyone. Denying RD blocks reads of file contents but still lets us delete the fixture.
    const deny = childProcess.spawnSync("icacls.exe", [unreadable, "/deny", "*S-1-1-0:(RD)"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.ifError(deny.error);
    assert.equal(deny.status, 0, deny.stderr || deny.stdout);
  } else {
    chmodSync(unreadable, 0o000);
  }

  const query = "MissingSymbol";
  const probe = childProcess.spawnSync(
    rg,
    ["--json", "--max-filesize", "2M", "-e", query, "--", cwd],
    {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.ifError(probe.error);
  if (probe.status !== 2 || !probe.stderr.includes("unreadable.js")) {
    t.skip(`ripgrep did not report the unreadable file (exit ${probe.status})`);
    return;
  }

  const result = await locateSymbols({ cwd, queries: [query] });
  assert.equal(result.text, `No matches found for: ${query}\nFiles over 2 MiB are not searched.`);
});

it("rejects a ripgrep error with a diagnostic", async (t) => {
  if (!rg) {
    t.skip("requires ripgrep");
    return;
  }

  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-rg-error-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "sample.js"), "Visible();\n");

  await assert.rejects(
    locateSymbols({ cwd, queries: ["MissingSymbol"], glob: ["["] }),
    /rg failed \(exit 2\):.*error parsing glob/,
  );
});

function locateWithoutRipgrep(options: LocateOptions): unknown {
  const { cwd } = options;
  const code = `
    const { locateForTest: locateSymbols } = await import(${JSON.stringify(new URL("./code-map.testing.ts", import.meta.url).href)});
    const { CodeMapError } = await import(${JSON.stringify(new URL("./errors.ts", import.meta.url).href)});
    try {
      console.log(JSON.stringify(await locateSymbols(${JSON.stringify(options)})));
    } catch (error) {
      if (!(error instanceof CodeMapError)) throw error;
      console.log(JSON.stringify({ ...error, message: error.message }));
    }
  `;
  const result: unknown = JSON.parse(
    childProcess.execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8",
      env: { ...process.env, PATH: "", Path: "", HOME: cwd, USERPROFILE: cwd },
      windowsHide: true,
    }),
  );
  if (result && typeof result === "object" && "code" in result)
    throw Object.assign(new Error(), result);
  return result;
}

for (const scanner of ["ripgrep", "Node fallback"]) {
  it(`applies the 2 MiB limit to directory scans and explicit files with ${scanner}`, async (t) => {
    if (scanner === "ripgrep" && !rg) return t.skip("requires ripgrep");
    const cwd = mkdtempSync(join(tmpdir(), "pi-locate-size-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const limitBytes = 2 * 1024 * 1024;
    const atLimit = "AtLimitNeedle\n";
    const overLimit = "OverLimitNeedle\n";
    writeFileSync(join(cwd, "at.txt"), atLimit.padEnd(limitBytes));
    writeFileSync(join(cwd, "over.txt"), overLimit.padEnd(limitBytes + 1));

    const locate = async (options: LocateOptions) =>
      scanner === "ripgrep" ? locateSymbols(options) : locateWithoutRipgrep(options);
    assert.partialDeepStrictEqual(
      await locate({ cwd, queries: ["AtLimitNeedle"], include: "refs" }),
      {
        totalRefs: 1,
        candidateFiles: 1,
        truncated: false,
      },
    );
    assert.partialDeepStrictEqual(
      await locate({ cwd, path: "at.txt", queries: ["AtLimitNeedle"], include: "refs" }),
      {
        totalRefs: 1,
        candidateFiles: 1,
        truncated: false,
      },
    );
    assert.partialDeepStrictEqual(await locate({ cwd, queries: ["OverLimitNeedle"] }), {
      text: "No matches found for: OverLimitNeedle\nFiles over 2 MiB are not searched.",
      totalRefs: 0,
      candidateFiles: 0,
      totalDefs: 0,
      truncated: false,
    });
    await assert.rejects(locate({ cwd, path: "over.txt", queries: ["OverLimitNeedle"] }), {
      name: "CodeMapError",
      code: "FILE_TOO_LARGE",
      detail: `over.txt (${limitBytes + 1} bytes) was not searched (over 2 MiB).`,
      facts: { path: "over.txt", maxBytes: limitBytes },
    });
  });

  it(`honors rooted and space-padded gitignore patterns with ${scanner}`, async (t) => {
    if (scanner === "ripgrep" && !rg) return t.skip("requires ripgrep");
    const cwd = mkdtempSync(join(tmpdir(), "pi-locate-gitignore-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, "sub"));
    writeFileSync(join(cwd, ".gitignore"), "/rooted.txt\r\npadded.txt   \r\n");
    for (const name of ["rooted.txt", "padded.txt", "sub/rooted.txt"]) {
      writeFileSync(join(cwd, name), "IgnoreNeedle\n");
    }

    const options = { cwd, queries: ["IgnoreNeedle"], include: "refs" } as const;
    const result =
      scanner === "ripgrep" ? await locateSymbols(options) : locateWithoutRipgrep(options);
    assert.partialDeepStrictEqual(result, {
      totalRefs: 1,
      candidateFiles: 1,
      text: "REFS (1 in 1 file):\n  sub/rooted.txt :: (top-level)\n    L1: IgnoreNeedle",
    });
  });

  it(`matches a literal opening bracket during a directory scan with ${scanner}`, async (t) => {
    if (scanner === "ripgrep" && !rg) return t.skip("requires ripgrep");
    const cwd = mkdtempSync(join(tmpdir(), "pi-locate-literal-bracket-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "[id.ts"), "const BracketNeedle = 1;\n");
    writeFileSync(join(cwd, "id.ts"), "const BracketNeedle = 2;\nBracketNeedle;\n");
    const options = { cwd, queries: ["BracketNeedle"], glob: ["[[]id.ts"] };
    const result =
      scanner === "ripgrep" ? await locateSymbols(options) : locateWithoutRipgrep(options);
    assert.partialDeepStrictEqual(result, { totalDefs: 1, totalRefs: 0, candidateFiles: 1 });
  });
}

it("drops stale scan hits in SnapshotLoader.parse when a file turns binary or invalid UTF-8", async (t) => {
  for (const payload of [Buffer.from("RaceNeedle\0"), Buffer.from([0x52, 0xff])]) {
    const cwd = mkdtempSync(join(tmpdir(), "pi-locate-nontext-race-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const target = join(cwd, "sample.ts");
    writeFileSync(target, "function other() { RaceNeedle(); }\n");

    const code = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { locateForTest: locateSymbols } = await import(${JSON.stringify(new URL("./code-map.testing.ts", import.meta.url).href)});
      const origRead = fs.readFileSync;
      let reads = 0;
      fs.readFileSync = function (...args) {
        if (args[0] === ${JSON.stringify(target)} && ++reads === 2) {
          fs.writeFileSync(${JSON.stringify(target)}, Buffer.from(${JSON.stringify([...payload])}));
        }
        return Reflect.apply(origRead, this, args);
      };
      syncBuiltinESMExports();
      console.log(JSON.stringify(await locateSymbols({ cwd: ${JSON.stringify(cwd)}, queries: ["RaceNeedle"] })));
    `;
    const result = JSON.parse(
      childProcess.execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        encoding: "utf8",
        env: { ...process.env, PATH: "", Path: "", HOME: cwd, USERPROFILE: cwd },
        windowsHide: true,
      }),
    ) as { totalDefs: number; totalRefs: number };
    assert.equal(result.totalDefs, 0);
    assert.equal(result.totalRefs, 0);
  }
});

it("matches ripgrep when targeting a file or subdirectory inside a directory-only gitignore rule", async (t) => {
  if (!rg) {
    t.skip("requires ripgrep");
    return;
  }
  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-ignored-root-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".git"));
  mkdirSync(join(cwd, "ignored_dir", "sub", "ignored_dir"), { recursive: true });
  writeFileSync(join(cwd, ".gitignore"), "ignored_dir/\n");
  const visibleFile = join(cwd, "ignored_dir", "sub", "a.ts");
  const nestedIgnored = join(cwd, "ignored_dir", "sub", "ignored_dir", "b.ts");
  writeFileSync(visibleFile, "export function IgnoredRootNeedle() {}\n");
  writeFileSync(nestedIgnored, "export function IgnoredRootNeedle() {}\n");

  const plan = buildScanPlan(["IgnoredRootNeedle"]);
  for (const targetPath of [visibleFile, join(cwd, "ignored_dir", "sub")]) {
    const req = { cwd, targetPath, plan, globs: undefined, noIgnore: false, signal: undefined };
    const rgRes = await scanCandidates(req);
    assert.equal(rgRes.usedRipgrep, true);
    const nodeRes = await scanWithNode(req);
    const toPaths = (matches: readonly { readonly relPath: string; readonly line: number }[]) =>
      matches.map((m) => `${m.relPath}:${m.line}`).sort();
    assert.deepEqual(toPaths(nodeRes.matches), toPaths(rgRes.matches));
    assert.deepEqual(toPaths(nodeRes.matches), ["ignored_dir/sub/a.ts:1"]);
  }
});
