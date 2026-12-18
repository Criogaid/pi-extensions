import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeSnapshotEntry, makeState, makeTask } from "../fixtures.testing.ts";
import { EMPTY_STATE } from "./model.ts";
import {
  decodeSnapshot,
  replayFromBranch,
  snapshotOf,
  TASKS_SNAPSHOT_TYPE,
} from "./persistence.ts";

const state = makeState(
  [
    makeTask("1", { progress: "Checked", owner: "agent", metadata: { nested: { value: true } } }),
    makeTask("3", { dependsOn: ["1"] }),
  ],
  9,
);
describe("strict branch snapshots", () => {
  it("round-trips every field and the allocation counter independently of the source", () => {
    const source = snapshotOf(state, "call");
    const decoded = decodeSnapshot(source);
    assert.deepEqual(decoded, state);
    assert.notEqual(decoded.tasks, source.tasks);
    assert.notEqual(decoded.tasks[0].metadata, source.tasks[0].metadata);
    assert.deepEqual(decodeSnapshot(snapshotOf(makeState([], 9))), makeState([], 9));
  });
  for (const patch of [
    { version: 1 },
    { version: 999 },
    { highWaterMark: -1 },
    { highWaterMark: "9" },
    { tasks: [makeTask("2"), makeTask("1")] },
    { tasks: [makeTask(), makeTask()] },
    { tasks: [makeTask("10")] },
    { tasks: [makeTask("1", { dependsOn: ["2"] })] },
    { tasks: [makeTask("1", { dependsOn: ["1"] })] },
    { tasks: [makeTask("1", { dependsOn: ["3"] }), makeTask("3", { dependsOn: ["1"] })] },
    { tasks: [{ ...makeTask(), blocks: [] }] },
    { tasks: [{ ...makeTask(), status: "deleted" }] },
    { unknown: true },
  ]) {
    it(`rejects unsupported or inconsistent snapshots: ${JSON.stringify(patch)}`, () => {
      const input = { ...snapshotOf(state), ...patch };
      const before = structuredClone(input);
      assert.throws(() => decodeSnapshot(input));
      assert.deepEqual(input, before);
    });
  }
  it("ignores unrelated branch entries without changing restored state", () => {
    const ignored = [
      null,
      "not a record",
      { type: "message", customType: TASKS_SNAPSHOT_TYPE, data: snapshotOf(makeState([], 20)) },
      { type: "custom", customType: "another-extension", data: snapshotOf(makeState([], 30)) },
    ];
    const first = makeSnapshotEntry(state);
    for (const entry of ignored) {
      assert.equal(replayFromBranch([entry]), EMPTY_STATE);
      assert.deepEqual(replayFromBranch([first, entry]), state);
    }
    const later = makeState([makeTask("10")]);
    assert.deepEqual(replayFromBranch([first, ...ignored, makeSnapshotEntry(later)]), later);
  });
  it("restores the last snapshot on the selected branch and never falls back past invalid data", () => {
    const later = makeState([makeTask("10")]);
    const first = makeSnapshotEntry(state);
    assert.deepEqual(replayFromBranch([first, makeSnapshotEntry(later)]), later);
    const invalid = { type: "custom", customType: TASKS_SNAPSHOT_TYPE, data: { version: 1 } };
    assert.throws(() => replayFromBranch([first, invalid]));
    assert.throws(() => replayFromBranch([invalid, first]));
    assert.equal(replayFromBranch([]), EMPTY_STATE);
    assert.deepEqual(
      replayFromBranch([{ type: "custom", customType: "another-extension", data: {} }, first]),
      state,
    );
  });
});
