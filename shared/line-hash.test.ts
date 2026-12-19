import assert from "node:assert/strict";
import { test } from "node:test";
import { computeLineHash } from "./line-hash.ts";

const ALLOWED = new Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ");

test("computeLineHash is stable and uses the configured base32 length", () => {
  const a = computeLineHash(3, "code", 4);
  const b = computeLineHash(3, "code", 4);
  assert.equal(a, b);
  assert.equal(a.length, 4);
  for (const ch of a) assert.ok(ALLOWED.has(ch), `bad char ${ch}`);
  for (let i = 0; i < 2000; i++) {
    const hash = computeLineHash(i + 1, `line ${i}`, 4);
    for (const ch of hash) assert.ok(ALLOWED.has(ch), `bad char ${ch} in ${hash}`);
  }
  for (let i = 1; i <= 20; i++) {
    assert.equal(computeLineHash(i, `content ${i}`, 8).length, 8);
  }
});

test("saved anchors retain the checksums from pi-hashline-edit at 817c7c7", () => {
  const vectors = [
    [1, "é🙂", 2, "BJ"],
    [1, "é🙂", 4, "R2BJ"],
    [1, "é🙂", 8, "03QNR2BJ"],
    [1, "\uFEFFhello", 4, "TWWX"],
    [2, "a\rb", 4, "0SQB"],
    [1, "", 4, "P1X2"],
    [123, "hello", 4, "E891"],
    [99, "function test() {}", 6, "F1066P"],
    [10000, "long line with symbols !@#$%^&*()_+-=[]{}|;:,.<>?/`~", 6, "FNRBK0"],
  ] as const;
  for (const [line, content, len, expected] of vectors) {
    assert.equal(
      computeLineHash(line, content, len),
      expected,
      JSON.stringify([line, content, len]),
    );
  }
});

test("different line number → different hash (even for identical content)", () => {
  assert.notEqual(computeLineHash(2, "", 4), computeLineHash(5, "", 4));
  assert.notEqual(computeLineHash(1, "}", 4), computeLineHash(2, "}", 4));
});

test("different content → different hash", () => {
  assert.notEqual(computeLineHash(1, "a", 4), computeLineHash(1, "b", 4));
});

test("truncated checksums can collide", () => {
  assert.equal(computeLineHash(1, "const value = 558;", 4), "TM02");
  assert.equal(computeLineHash(1, "const value = 9344;", 4), "TM02");
});
