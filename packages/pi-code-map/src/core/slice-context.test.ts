import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { readSlice } from "./slice.ts";

it("expands context at file boundaries and merges only ranges that touch after expansion", async () => {
  const source = Array.from({ length: 13 }, (_, index) => `line ${index + 1}`).join("\n");
  const result = await readSlice("sample.txt", {
    source,
    ranges: [
      { start: 12, end: 12 },
      { start: 6, end: 6 },
      { start: 1, end: 1 },
    ],
    contextLines: 2,
  });

  assert.deepEqual(
    result.resolvedRanges.map(({ start, end }) => [start, end]),
    [
      [1, 8],
      [10, 13],
    ],
  );
  assert.deepEqual(result.shownRanges, [
    { start: 1, end: 8 },
    { start: 10, end: 13 },
  ]);
  assert.equal(
    result.text,
    [
      "sample.txt · 13 lines (2 slices)",
      "--- L1-L8 ---",
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "--- L10-L13 ---",
      "line 10",
      "line 11",
      "line 12",
      "line 13",
    ].join("\n"),
  );
});

for (const prefix of ["", "a"]) {
  it(`keeps whole emoji in a non-editable preview with ${prefix.length} extra ASCII characters`, async () => {
    const maxChars = 32_000;
    const result = await readSlice("a", {
      source: prefix + "🙂".repeat(20_000),
      wholeFile: true,
      anchors: true,
      maxChars,
    });

    assert.equal(result.truncated, true);
    assert.ok(result.text.isWellFormed(), "the preview must keep complete UTF-16 surrogate pairs");
    // Depending on prefix parity the last available code unit may not fit another emoji.
    assert.ok(result.text.length <= maxChars && result.text.length >= maxChars - 1);
    assert.deepEqual(result.shownRanges, []);
    const preview = result.text.split("\n").find((line) => line.includes("🙂"));
    assert.ok(preview);
    assert.ok(preview.includes(prefix + "🙂") && preview.includes("…"));
    assert.match(preview, /1/);
    assert.doesNotMatch(preview, /1#/);
  });
}

it("prints a numbered preview only when a whole source character fits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slice-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "sample.txt");
  writeFileSync(path, "x".repeat(500));
  const options = {
    displayPath: "sample.txt",
    wholeFile: true,
    anchors: true,
    hashLen: 8,
  } as const;
  const full = await readSlice(path, options);
  const anchor = full.text.match(/^1#[0-9A-HJKMNP-TV-Z]{8}§/m)?.[0];
  assert.ok(anchor, full.text);

  // Find the transition without fixing the length of the recovery message.
  let tightBudgetChars = 1;
  let previewBudgetChars = 400;
  while (previewBudgetChars - tightBudgetChars > 1) {
    const maxChars = Math.floor((previewBudgetChars + tightBudgetChars) / 2);
    const sample = await readSlice(path, { ...options, maxChars });
    if (sample.text.includes("x…")) previewBudgetChars = maxChars;
    else tightBudgetChars = maxChars;
  }
  const tight = await readSlice(path, { ...options, maxChars: tightBudgetChars });
  assert.equal(tight.truncated, true);
  assert.ok(tight.text.length <= tightBudgetChars, tight.text);
  assert.match(tight.text, /single line L1 is 500 chars/);
  assert.doesNotMatch(tight.text, /^1#|x…/m);
  assert.deepEqual(tight.shownRanges, []);

  const preview = await readSlice(path, { ...options, maxChars: previewBudgetChars });
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, previewBudgetChars, preview.text);
  assert.match(preview.text, /^[^#\n]*1[^#\n]*x…/m);
  assert.doesNotMatch(preview.text, /1#/);
  assert.deepEqual(preview.shownRanges, []);
});

it("reads an empty file as zero lines without emitting a phantom anchor", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slice-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "empty.txt");
  writeFileSync(path, "");

  const result = await readSlice(path, {
    displayPath: "empty.txt",
    wholeFile: true,
    anchors: true,
  });
  assert.equal(result.totalLines, 0);
  assert.deepEqual(result.shownRanges, []);
  assert.equal(result.text, "empty.txt · 0 lines (0 slices, anchored)");
});

it("fits a Unicode source line at the exact character budget", async () => {
  const options = { source: "😀 é\n", wholeFile: true } as const;
  const full = await readSlice("sample.txt", options);
  const budgeted = await readSlice("sample.txt", { ...options, maxChars: full.text.length });

  assert.equal(budgeted.truncated, false);
  assert.deepEqual(budgeted.shownRanges, [{ start: 1, end: 1 }]);
  assert.equal(budgeted.text, full.text);
});
