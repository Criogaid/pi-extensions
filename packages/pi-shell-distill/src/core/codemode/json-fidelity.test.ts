import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasLossyNumberOrDuplicateKey } from "./json-fidelity.ts";

describe("hasLossyNumberOrDuplicateKey", () => {
  it("ignores escaped quotes, backslashes and numeric text inside keys and strings", () => {
    const json = String.raw`{"a\"b\\c":"a\"b\\c","\\":"\"key\": -0, 1e400"}`;
    assert.equal(hasLossyNumberOrDuplicateKey(json), false);
  });

  it("does not count a string value as another occurrence of its key", () => {
    assert.equal(hasLossyNumberOrDuplicateKey('{"key":"key"}'), false);
  });

  it("compares decoded keys even when they use different escapes", () => {
    assert.equal(
      hasLossyNumberOrDuplicateKey(String.raw`{"a\"\\":1,"\u0061\u0022\u005c":2}`),
      true,
    );
  });

  it("keeps sibling and nested object keys in separate scopes", () => {
    assert.equal(hasLossyNumberOrDuplicateKey('{"id":[{"id":1},{"id":2}]}'), false);
    assert.equal(hasLossyNumberOrDuplicateKey('{"id":{"id":1}}'), false);
    assert.equal(hasLossyNumberOrDuplicateKey('{"id":[{"id":1}],"id":2}'), true);
  });

  it("allows trailing decimal zeros but detects sign loss, overflow and rounding", () => {
    for (const token of ["1.0", "0.1000"]) {
      assert.equal(hasLossyNumberOrDuplicateKey(token), false, token);
    }
    for (const token of ["-0", "1e400", "12345678901234567890"]) {
      assert.equal(hasLossyNumberOrDuplicateKey(token), true, token);
    }
  });
});
