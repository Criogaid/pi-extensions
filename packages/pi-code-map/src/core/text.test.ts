import assert from "node:assert/strict";
import { it } from "node:test";
import { clampChars, clampText, sliceHeadBytes, utf8Bytes } from "./text.ts";

it("fits ASCII text below and at the byte limit, reserving three bytes for the ellipsis above it", () => {
  assert.equal(clampText("abc", 4), "abc");
  assert.equal(clampText("abcd", 4), "abcd");
  assert.equal(clampText("abcde", 4), "a…");
  assert.equal(clampChars("abcde", 4), "abc…");
});

for (const { name, source, prefixes } of [
  { name: "CJK", source: "中文a", prefixes: ["", "中", "中文", "中文a"] },
  { name: "emoji", source: "a😀b", prefixes: ["", "a", "a😀", "a😀b"] },
  { name: "lone surrogate", source: "a\uD800b", prefixes: ["", "a", "a\uD800", "a\uD800b"] },
]) {
  it(`slices and clamps ${name} only at code point boundaries within every byte budget`, () => {
    const size = Buffer.byteLength(source, "utf8");
    assert.equal(utf8Bytes(source), size);
    const longestPrefix = (budget: number) =>
      prefixes.filter((p) => Buffer.byteLength(p) <= budget).at(-1);
    for (let budget = 0; budget <= size + 1; budget++) {
      const head = sliceHeadBytes(source, budget);
      const clamped = clampText(source, budget);
      assert.equal(head, longestPrefix(budget), `slice at ${budget} bytes`);
      assert.equal(
        clamped,
        size <= budget ? source : budget < 3 ? "" : `${longestPrefix(budget - 3)}…`,
        `clamp at ${budget} bytes`,
      );
      assert.ok(Buffer.byteLength(head) <= budget);
      assert.ok(Buffer.byteLength(clamped) <= budget);
    }
  });
}

it("keeps fitting text even when there is too little room for an ellipsis", () => {
  for (const budget of [0, 1, 2, 3]) {
    assert.equal(clampText("a", budget), budget === 0 ? "" : "a");
    assert.equal(clampText("abcd", budget), budget < 3 ? "" : "…");
  }
  assert.equal(clampText("中", 3), "中");
  assert.equal(clampText("é", 2), "é");
});
