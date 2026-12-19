import assert from "node:assert/strict";
import { utf8Bytes } from "./text.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { sliceForTest as readSlice } from "./code-map.testing.ts";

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
  it(`keeps whole emoji in a non-editable preview with ${prefix.length} extra ASCII bytes`, async () => {
    const maxBytes = 32_000;
    const result = await readSlice("a", {
      source: prefix + "🙂".repeat(20_000),
      wholeFile: true,
      anchors: true,
      maxBytes,
    });

    assert.equal(result.truncated, true);
    assert.ok(result.text.isWellFormed(), "the preview must keep complete UTF-16 surrogate pairs");
    // Up to three bytes may be unused when another four-byte emoji does not fit.
    assert.ok(utf8Bytes(result.text) <= maxBytes && utf8Bytes(result.text) >= maxBytes - 3);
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
  let tightBudgetBytes = 1;
  let previewBudgetBytes = 400;
  while (previewBudgetBytes - tightBudgetBytes > 1) {
    const maxBytes = Math.floor((previewBudgetBytes + tightBudgetBytes) / 2);
    const sample = await readSlice(path, { ...options, maxBytes });
    if (sample.text.includes("x…")) previewBudgetBytes = maxBytes;
    else tightBudgetBytes = maxBytes;
  }
  const tight = await readSlice(path, { ...options, maxBytes: tightBudgetBytes });
  assert.equal(tight.truncated, true);
  assert.ok(utf8Bytes(tight.text) <= tightBudgetBytes, tight.text);
  assert.match(tight.text, /single line L1 is 500 bytes/);
  assert.doesNotMatch(tight.text, /^1#|x…/m);
  assert.deepEqual(tight.shownRanges, []);

  const preview = await readSlice(path, { ...options, maxBytes: previewBudgetBytes });
  assert.equal(preview.truncated, true);
  assert.equal(utf8Bytes(preview.text), previewBudgetBytes, preview.text);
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
  assert.equal(result.plan.lines.length, 0);
  assert.deepEqual(result.shownRanges, []);
  assert.equal(result.text, "empty.txt · 0 lines (0 slices, anchored)");
});

it("fits a Unicode source line at the exact byte budget", async () => {
  const options = { source: "😀 é\n", wholeFile: true } as const;
  const full = await readSlice("sample.txt", options);
  const budgeted = await readSlice("sample.txt", { ...options, maxBytes: utf8Bytes(full.text) });

  assert.equal(budgeted.truncated, false);
  assert.deepEqual(budgeted.shownRanges, [{ start: 1, end: 1 }]);
  assert.equal(budgeted.text, full.text);
});

it("keeps whole CJK source lines within a tight byte budget and preserves the ASCII result", async () => {
  const maxBytes = 240;
  const lines = Array.from({ length: 10 }, (_, i) => `${i + 1} ${"中文".repeat(8)}`);
  const source = lines.join("\n");
  const result = await readSlice("sample.txt", { source, wholeFile: true, maxBytes });
  assert.ok(utf8Bytes(result.text) <= maxBytes);
  assert.equal(result.truncated, true);
  const [shown] = result.shownRanges;
  assert.ok(shown && shown.start === 1 && shown.end < lines.length);
  assert.match(
    result.text,
    new RegExp(`truncated at L${shown.end + 1} by ${maxBytes}-byte budget`),
  );
  assert.deepEqual(result.text.split("\n").slice(2, -1), lines.slice(0, shown.end));

  const ascii = source.replaceAll("中文", "ab");
  const full = await readSlice("sample.txt", { source: ascii, wholeFile: true });
  const budgeted = await readSlice("sample.txt", { source: ascii, wholeFile: true, maxBytes });
  assert.ok(utf8Bytes(full.text) <= maxBytes);
  assert.equal(budgeted.truncated, false);
  assert.equal(budgeted.text, full.text);
});
