import assert from "node:assert/strict";
import { it } from "node:test";
import { codeMapBudgets } from "./budgets.ts";

for (const [window, outlineBytes, sliceBytes] of [
  [undefined, 24_000, 32_000],
  [0, 24_000, 32_000],
  [-1, 24_000, 32_000],
  [16_000.5, 24_000, 32_000],
  [16_000, 4096, 4096],
  [128_000, 16_000, 32_000],
  [1_000_000, 125_000, 250_000],
  [10_000_000, 524_288, 1_048_576],
] as const) {
  it(`chooses documented budgets for context window ${window}`, () => {
    assert.deepEqual(codeMapBudgets(window), {
      outlineBytes,
      sliceBytes,
      locateBytes: outlineBytes,
    });
  });
}
