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
    ranges: [{ start: 12, end: 12 }, { start: 6, end: 6 }, { start: 1, end: 1 }],
    contextLines: 2,
  });

  assert.deepEqual(result.resolvedRanges.map(({ start, end }) => [start, end]), [[1, 8], [10, 13]]);
  assert.deepEqual(result.shownRanges, [{ start: 1, end: 8 }, { start: 10, end: 13 }]);
  assert.equal(result.text, [
    "sample.txt · 13 lines (2 slices)",
    "--- L1-L8 ---",
    "line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8",
    "--- L10-L13 ---",
    "line 10", "line 11", "line 12", "line 13",
  ].join("\n"));
});

for (const [prefix, anchor, unusedChars] of [["", "1#SR72§", 0], ["a", "1#53NS§", 1]] as const) {
  it(`keeps whole emoji in an anchored giant-line preview with ${prefix.length} extra ASCII characters`, async () => {
    const maxChars = 32_000;
    const result = await readSlice("a", {
      source: prefix + "🙂".repeat(20_000),
      wholeFile: true,
      anchors: true,
      maxChars,
    });

    assert.equal(result.truncated, true);
    assert.ok(result.text.isWellFormed(), "the preview must keep complete UTF-16 surrogate pairs");
    // The one-character prefix leaves the cut between the two units of the next emoji.
    assert.equal(result.text.length, maxChars - unusedChars);
    assert.deepEqual(result.shownRanges, [{ start: 1, end: 1 }]);
    const preview = result.text.split("\n")[2];
    assert.ok(preview.startsWith(`${anchor}${prefix}🙂`), "the preview must include the full anchor and source");
    assert.ok(preview.endsWith("…"));
  });
}

it("prints a preview only if the complete anchor and source character fit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slice-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "sample.txt");
  writeFileSync(path, "x".repeat(500));
  const options = { displayPath: "sample.txt", wholeFile: true, anchors: true, hashLen: 8 } as const;
  const full = await readSlice(path, options);
  const anchor = full.text.match(/^1#[0-9A-HJKMNP-TV-Z]{8}§/m)?.[0];
  assert.ok(anchor, full.text);

  // In UTF-16 code units, 196 fits the header, recovery hint, anchor, one source character and ellipsis.
  const previewBudgetChars = 196;
  const tightBudgetChars = previewBudgetChars - 1;
  const tight = await readSlice(path, { ...options, maxChars: tightBudgetChars });
  assert.equal(tight.truncated, true);
  assert.ok(tight.text.length <= tightBudgetChars, tight.text);
  assert.match(tight.text, /single line L1 is 500 chars/);
  assert.doesNotMatch(tight.text, /^1#/m);
  assert.deepEqual(tight.shownRanges, []);

  const preview = await readSlice(path, { ...options, maxChars: previewBudgetChars });
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, previewBudgetChars, preview.text);
  assert.ok(preview.text.split("\n").includes(`${anchor}x…`), preview.text);
  assert.deepEqual(preview.shownRanges, [{ start: 1, end: 1 }]);
});

it("reads an empty file as zero lines without emitting a phantom anchor", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slice-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "empty.txt");
  writeFileSync(path, "");

  const result = await readSlice(path, { displayPath: "empty.txt", wholeFile: true, anchors: true });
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
