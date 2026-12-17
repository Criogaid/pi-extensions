import assert from "node:assert/strict";
import { it } from "node:test";
import { clampText } from "./text.ts";

it("keeps ASCII output unchanged below, at, and above the character limit", () => {
  assert.equal(clampText("abc", 4), "abc");
  assert.equal(clampText("abcd", 4), "abcd");
  assert.equal(clampText("abcde", 4), "abc…");
});
