import assert from "node:assert/strict";
import test from "node:test";
import {
  countedContextBytes,
  FALLBACK_OUTPUT_BYTES,
  formatByteSize,
  leadingEntriesWithin,
  MAX_COUNTED_CONTEXT_KIB,
  utf8Bytes,
  windowShareBytes,
} from "./budgets.ts";

const share = { divisor: 4, minBytes: 1024 };

test("unusable context windows have no counted capacity and use the fallback budget", () => {
  assert.equal(FALLBACK_OUTPUT_BYTES, 51_200);
  for (const window of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.equal(countedContextBytes(window), undefined, String(window));
    assert.equal(windowShareBytes(window, share), 51_200, String(window));
    assert.equal(windowShareBytes(window, { ...share, fallbackBytes: 2048 }), 2048, String(window));
  }
});

test("valid context windows are counted and divided into whole bytes", () => {
  assert.equal(countedContextBytes(128_000), 128_000);
  assert.equal(countedContextBytes(1_000_000), 1_000_000);
  assert.equal(windowShareBytes(128_000, share), 32_000);
  assert.equal(windowShareBytes(1_000_000, share), 250_000);
  assert.equal(windowShareBytes(128_003, share), 32_000);
});

test("tiny context windows still receive the minimum budget", () => {
  assert.equal(countedContextBytes(1), 1);
  assert.equal(windowShareBytes(1, share), 1024);
});

test("counted capacity and window shares are capped at a 4 MiB context", () => {
  assert.equal(MAX_COUNTED_CONTEXT_KIB, 4096);
  const cap = 4 * 1024 * 1024;
  for (const window of [cap, cap + 1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(countedContextBytes(window), cap);
    assert.equal(windowShareBytes(window, share), 1024 * 1024);
  }
});

test("utf8Bytes counts bytes for ASCII, CJK and emoji", () => {
  assert.equal(utf8Bytes(""), 0);
  assert.equal(utf8Bytes("abc"), 3);
  assert.equal(utf8Bytes("中文"), 6);
  assert.equal(utf8Bytes("🙂"), 4);
  assert.equal(utf8Bytes("abc中文🙂"), 13);
});

test("leadingEntriesWithin keeps complete entries at the exact UTF-8 JSON byte limit", () => {
  const entries = ["文", "🙂"];
  assert.deepEqual(leadingEntriesWithin(entries, 14), entries);
  assert.deepEqual(leadingEntriesWithin(entries, 13), ["文"]);
  assert.deepEqual(leadingEntriesWithin(entries, 7), ["文"]);
  assert.deepEqual(leadingEntriesWithin(entries, 6), []);
  assert.deepEqual(leadingEntriesWithin(["文", "a"], 5), []);
});

test("formatByteSize uses whole MiB or KiB rounded to one decimal", () => {
  for (const [bytes, expected] of [
    [200_000, "195.3 KiB"],
    [1024, "1 KiB"],
    [50 * 1024, "50 KiB"],
    [1023 * 1024, "1023 KiB"],
    [1024 * 1024, "1 MiB"],
    [1025 * 1024, "1025 KiB"],
    [4 * 1024 * 1024, "4 MiB"],
    [64 * 1024 * 1024, "64 MiB"],
  ] as const) {
    assert.equal(formatByteSize(bytes), expected);
  }
});
