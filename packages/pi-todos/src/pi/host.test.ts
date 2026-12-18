import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatError, isStaleCtxError, sessionIdOf, unlessStale } from "./host.ts";

describe("host boundary", () => {
  it("ignores only stale-context errors and propagates other failures", () => {
    const stale = new Error("Extension context is stale after session replacement");
    assert.equal(isStaleCtxError(stale), true);
    assert.equal(
      unlessStale(() => {
        throw stale;
      }),
      undefined,
    );
    const failure = new Error("session unavailable");
    assert.equal(isStaleCtxError(failure), false);
    assert.throws(
      () =>
        unlessStale(() => {
          throw failure;
        }),
      failure,
    );
    assert.equal(
      unlessStale(() => "session"),
      "session",
    );
  });

  it("reads session identity and formats thrown values", () => {
    assert.equal(sessionIdOf({ sessionManager: { getSessionId: () => "child" } }), "child");
    assert.equal(formatError(new Error("Failed")), "Failed");
    assert.equal(formatError("Cancelled"), "Cancelled");
  });
});
