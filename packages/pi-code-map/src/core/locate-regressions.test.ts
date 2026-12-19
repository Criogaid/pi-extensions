import assert from "node:assert/strict";
import { utf8Bytes } from "./text.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { locateForTest as locateSymbols } from "./code-map.testing.ts";

it("reports the ripgrep match-event cap and returns the same path-ordered partial scan", async (t) => {
  const bundledRg = join(
    homedir(),
    ".pi",
    "agent",
    "bin",
    process.platform === "win32" ? "rg.exe" : "rg",
  );
  if (
    !["rg", bundledRg].some(
      (bin) => spawnSync(bin, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0,
    )
  ) {
    t.skip("requires ripgrep JSON events");
    return;
  }

  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-overflow-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // JSON uses six characters per control byte, so three files fill the cap before a reverse scan reaches a.txt.
  const line = `OverflowNeedle ${"\u0001".repeat(10 * 1024)}\n`;
  for (const name of ["d", "b", "c", "a"]) {
    writeFileSync(join(cwd, `${name}.txt`), line.repeat(190));
  }

  const scan = () =>
    locateSymbols({ cwd, queries: ["OverflowNeedle"], include: "refs", maxRefsPerQuery: 1 });
  const first = await scan();
  assert.match(first.text, /partial scan: per-file\/scan match cap reached/);
  assert.match(first.text, /\ba\.txt :: \(top-level\)/);
  assert.equal((await scan()).text, first.text);
  assert.equal((await scan()).text, first.text);
});

const referenceCases = [
  {
    title:
      "promotes a live case-insensitive word above an exact comment and reports omitted substring hits",
    source: "// Needle\nneedle();\nneedleSuffix();\n",
    query: "Needle",
    expected: [
      "REFS (1 in 1 file (+1 substring)):",
      "  sample.js :: (top-level)",
      "    L2: needle();",
    ],
  },
  {
    title: "promotes a live substring when the exact word appears only in a comment",
    source: "// Needle\nneedleSuffix();\n",
    query: "Needle",
    expected: ["REFS (1 in 1 file):", "  sample.js :: (top-level)", "    L2: needleSuffix();"],
  },
  {
    title: "keeps the exact tier and reports two looser matches when every hit is in a comment",
    source: "// Needle\n// needle\n// needleSuffix\n",
    query: "Needle",
    expected: [
      "REFS (1 in 1 file (+2 case-insensitive/substring)):",
      "  sample.js :: (top-level)",
      "    L1: // Needle",
    ],
  },
  {
    title: "finds a qualified member call split across lines",
    source: "Owner\n  .member();\n",
    query: "Owner.member",
    expected: ["REFS (1 in 1 file):", "  sample.js :: (top-level)", "    L2: .member();"],
  },
  {
    title: "excludes a member reference from a file lacking the queried owner",
    source: "member();\n",
    query: "Owner.member",
    expected: ["REFS (0)", "Files over 2 MiB are not searched."],
  },
  {
    title: "finds a qualified JavaScript reference with a Unicode escape in the owner",
    source: String.raw`\u004fwner.member();` + "\n",
    query: "Owner.member",
    expected: [
      "REFS (1 in 1 file):",
      "  sample.js :: (top-level)",
      String.raw`    L1: \u004fwner.member();`,
    ],
  },
];

for (const { title, source, query, expected } of referenceCases) {
  it(title, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-locate-ranking-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const path = "sample.js";
    writeFileSync(join(cwd, path), source);

    const result = await locateSymbols({ cwd, path, queries: [query], include: "refs" });
    assert.equal(result.text, expected.join("\n"));
  });
}

it("places the size notice after the first requested empty kind in a batch", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-empty-kind-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, "sample.js"),
    "function Defined() {}\nCalled();\nfunction Used() {}\nUsed();\n",
  );
  const notice = "Files over 2 MiB are not searched.";

  for (const [queries, emptyKind] of [
    [["Defined", "Called", "Used"], "REFS (0)"],
    [["Called", "Defined", "Used"], "DEFS (0)"],
  ] as const) {
    const result = await locateSymbols({ cwd, queries });
    assert.equal(result.totalDefs, 2);
    assert.equal(result.totalRefs, 2);
    const lines = result.text.split("\n");
    const firstEmpty = lines.findIndex((line) => line === "DEFS (0)" || line === "REFS (0)");
    assert.equal(lines[firstEmpty], emptyKind);
    assert.equal(lines[firstEmpty + 1], notice);
    assert.equal(lines.filter((line) => line === notice).length, 1);
  }

  const { text } = await locateSymbols({ cwd, queries: ["Used"] });
  assert.ok(!text.includes(notice), text);
  const defsOnly = await locateSymbols({ cwd, queries: ["Defined"], include: "defs" });
  assert.ok(!defsOnly.text.includes(notice), defsOnly.text);
  const refsOnly = await locateSymbols({ cwd, queries: ["Called"], include: "refs" });
  assert.ok(!refsOnly.text.includes(notice), refsOnly.text);

  const maxBytes = 100;
  const cut = await locateSymbols({ cwd, queries: ["Defined", "Called", "Used"], maxBytes });
  assert.equal(cut.truncated, true);
  assert.ok(utf8Bytes(cut.text) <= maxBytes, cut.text);
  assert.ok(cut.text.endsWith(`\n${notice}`), cut.text);
});

it("rejects backslashes in positive and negated globs before scanning", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-backslash-glob-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const pattern of [String.raw`src\*.ts`, String.raw`!src\*.ts`]) {
    await assert.rejects(
      locateSymbols({ cwd, queries: ["Needle"], glob: ["[", pattern] }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(`glob[1] (${JSON.stringify(pattern)})`), error.message);
        assert.match(error.message, /contains a backslash/);
        return true;
      },
    );
  }
});

it("uses the index budget first and counts definitions with no source line shown", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-locate-body-budget-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const partialBodyBytes = 270;
  // A long query header leaves room for a body when the index stops at the preceding line.
  const third = `Third${"x".repeat(partialBodyBytes)}`;
  const thirdSource = `function ${third}() { return 3; }`;
  writeFileSync(
    join(cwd, "sample.ts"),
    [
      "function First() {",
      ...Array.from({ length: 20 }, (_, i) => `  // step ${i + 1}`),
      "}",
      "",
      "function Second() { return 2; }",
      "",
      thirdSource,
      "",
    ].join("\n"),
  );
  const options = { cwd, queries: ["First", "Second", third], include: "defs" } as const;
  const index = await locateSymbols(options);
  assert.equal(index.totalDefs, 3);

  const indexCutNote = "[... index truncated; narrow path/glob or queries]";
  const firstIndexLines = index.text.split("\n").slice(0, 3);
  assert.match(firstIndexLines[2], /sample\.ts \[L1-22\]/);
  const expectedCutIndex = [...firstIndexLines, indexCutNote].join("\n");
  const indexBudget = utf8Bytes(expectedCutIndex);

  await t.test("keeps the narrowing advice within the index budget without readDefs", async () => {
    const cutIndex = await locateSymbols({ ...options, maxBytes: indexBudget });
    assert.equal(cutIndex.truncated, true);
    assert.equal(cutIndex.text, expectedCutIndex);
    assert.ok(utf8Bytes(cutIndex.text) <= indexBudget, cutIndex.text);
  });

  const cutWithBodies = await locateSymbols({ ...options, readDefs: true, maxBytes: indexBudget });
  assert.equal(cutWithBodies.truncated, true);
  assert.equal(cutWithBodies.text, expectedCutIndex);
  assert.ok(utf8Bytes(cutWithBodies.text) <= indexBudget, cutWithBodies.text);
  assert.equal(cutWithBodies.omittedBodies, 3);

  for (const suffix of ["…", "\n[bodies…]", "\n[... 3 definition bodies omitted]"]) {
    const maxBytes = utf8Bytes(index.text + suffix);
    const result = await locateSymbols({ ...options, readDefs: true, maxBytes });
    assert.equal(result.text, index.text + suffix);
    assert.equal(result.omittedBodies, 3);
    assert.equal(result.truncated, true);
  }

  const beforeThird = index.text.split(`\n=== locate: ${third} ===`)[0];
  const partialIndex = `${beforeThird}\n${indexCutNote}`;
  const maxBytes = utf8Bytes(partialIndex) + partialBodyBytes;
  const partial = await locateSymbols({ ...options, readDefs: true, maxBytes });
  assert.ok(
    partial.text.startsWith(`${partialIndex}\n\n=== DEFINITION BODIES ===\n`),
    partial.text,
  );
  assert.ok(utf8Bytes(partial.text) <= maxBytes, partial.text);
  assert.equal(partial.truncated, true);
  const body = partial.text.slice(partialIndex.length);
  assert.match(body, /^function First\(\) \{$/m);
  const resume = body.match(/truncated at L(\d+)/);
  assert.ok(resume, body);
  const resumeLine = Number(resume[1]);
  assert.ok(resumeLine > 2 && resumeLine <= 22, body);
  assert.ok(body.includes(`  // step ${resumeLine - 2}\n`), body);
  assert.ok(!body.includes(`  // step ${resumeLine - 1}\n`), body);
  assert.doesNotMatch(body, /^function (Second|Third\w*)\(/m);
  assert.match(body, /\[\.\.\. 2 definition bodies omitted\]$/);
  assert.equal(partial.omittedBodies, 2);

  const full = await locateSymbols({ ...options, readDefs: true });
  assert.equal(full.truncated, false);
  assert.equal(full.omittedBodies, 0);
  assert.ok(full.text.slice(index.text.length).split("\n").includes(thirdSource), full.text);
});
