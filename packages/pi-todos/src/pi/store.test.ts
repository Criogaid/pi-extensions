import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeState, makeTask } from "../fixtures.testing.ts";
import { EMPTY_STATE } from "./model.ts";
import {
  __resetState,
  clearForeground,
  evictSession,
  failSession,
  getForeground,
  getForegroundState,
  getTaskState,
  setForeground,
  setTaskState,
} from "./store.ts";

describe("session task state", () => {
  it("keeps states, counters and eviction local to the specified session", () => {
    const parent = makeState([makeTask()], 8);
    const child = makeState([makeTask("2")], 10);
    assert.equal(getTaskState("missing"), EMPTY_STATE);
    setTaskState("parent", parent);
    setTaskState("child", child);
    setTaskState("parent", makeState([], parent.highWaterMark));
    assert.deepEqual(getTaskState("parent"), makeState([], 8));
    assert.equal(getTaskState("child"), child);
    evictSession("parent");
    assert.equal(getTaskState("parent"), EMPTY_STATE);
    assert.equal(getTaskState("child"), child);
  });

  it("shows only the selected foreground and resets every session", () => {
    const first = makeState([makeTask()]);
    const second = makeState([makeTask("2")]);
    setTaskState("first", first);
    setTaskState("second", second);
    assert.equal(getForegroundState(), EMPTY_STATE);
    setForeground("first");
    assert.equal(getForegroundState(), first);
    setForeground("second");
    assert.equal(getForegroundState(), second);
    clearForeground();
    assert.equal(getForeground(), undefined);
    assert.equal(getForegroundState(), EMPTY_STATE);
    assert.equal(getTaskState("first"), first);
    setForeground("first");
    failSession("first", new Error("bad snapshot"));
    assert.equal(getForegroundState(), EMPTY_STATE);
    assert.throws(() => getTaskState("first"));
    __resetState();
    assert.equal(getForeground(), undefined);
    assert.equal(getTaskState("first"), EMPTY_STATE);
    assert.equal(getTaskState("second"), EMPTY_STATE);
  });
});
