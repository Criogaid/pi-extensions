import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { waitForState } from "./wait-for-state.ts";

test("waitForState times out when an awaited check never settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const check = t.mock.fn(() => new Promise<never>(() => {}));
  const failure = assert.rejects(
    waitForState(check, { timeoutMs: 25 }),
    /Waiting for state timed out after 25 ms/,
  );
  t.mock.timers.tick(25);
  const rejected = await Promise.race([
    failure.then(() => true),
    setImmediate(false),
  ]);
  assert.equal(
    rejected,
    true,
    "waitForState is still pending after its deadline",
  );
  assert.equal(check.mock.callCount(), 1);
});
