import assert from "node:assert/strict";
import { it } from "node:test";
import { caseFoldTables, foldCase } from "./case-fold.ts";

it("agrees on long s in both directions of simple case folding", () => {
  const { foldByCp, equivByFold } = caseFoldTables();
  const equivalents = equivByFold.get("s");
  assert.ok(equivalents);
  for (const letter of ["s", "S", "ſ"]) {
    const cp = letter.charCodeAt(0);
    assert.equal(foldByCp.get(cp), "s");
    assert.ok(equivalents.includes(cp));
    assert.equal(foldCase(letter), "s");
  }
});
