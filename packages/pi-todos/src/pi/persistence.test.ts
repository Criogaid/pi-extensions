import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeSnapshotEntry, makeState, makeTask } from "../fixtures.testing.ts";
import { EMPTY_STATE } from "./model.ts";
import {
  decodeSnapshot,
  replayFromBranch,
  snapshotEntries,
  snapshotOf,
  TASKS_SNAPSHOT_TYPE,
} from "./persistence.ts";

const state = makeState(
  [
    makeTask("1", { progress: "Checked", owner: "agent", metadata: { nested: { value: true } } }),
    makeTask("3", {
      dependsOn: ["1"],
      status: "skipped",
      skipReason: "Covered elsewhere",
      progress: "Started",
    }),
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
  it("loads version 2 snapshots written before skipped tasks were introduced", () => {
    const tasks = [
      makeTask("1"),
      makeTask("2", { status: "in_progress", progress: "Working" }),
      makeTask("3", { status: "completed" }),
    ];
    assert.deepEqual(decodeSnapshot({ version: 2, tasks, highWaterMark: 9 }), makeState(tasks, 9));
  });
  for (const task of [
    makeTask("1", { status: "skipped", progress: "An earlier checkpoint" }),
    makeTask("1", { status: "pending", skipReason: "Out of scope" }),
  ]) {
    it(`rejects a ${task.status} snapshot with an inconsistent skip reason`, () => {
      assert.throws(() => decodeSnapshot(snapshotOf(makeState([task]))), {
        code: "INVALID_ARGUMENTS",
        field: "skipReason",
        id: "1",
      });
    });
  }
  it("enforces the persisted skip reason code-point limit", () => {
    const skipReason = `x${"\u0301".repeat(499)}`;
    const task = makeTask("1", { status: "skipped", skipReason });
    const valid = makeState([task]);
    assert.deepEqual(decodeSnapshot(snapshotOf(valid)), valid);
    const invalid = makeState([{ ...task, skipReason: `${skipReason}\u0301` }]);
    assert.throws(() => decodeSnapshot(snapshotOf(invalid)), {
      code: "INVALID_ARGUMENTS",
      field: "snapshot.task/skipReason",
    });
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
    { tasks: [{ ...makeTask(), status: "skipped", skipReason: null }] },
    { tasks: [makeTask("1", { status: "skipped", skipReason: " \t" })] },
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
  it("yields raw task snapshot data and timestamps in branch order", () => {
    const first = makeSnapshotEntry(state);
    const later = {
      ...makeSnapshotEntry(makeState([makeTask("10")])),
      timestamp: "2026-01-02T00:00:00.000Z",
    };
    const malformed = { type: "custom", customType: TASKS_SNAPSHOT_TYPE, data: { version: 1 } };
    const branch = [null, first, { ...later, customType: "unrelated" }, [], later, malformed];
    assert.deepEqual(
      [...snapshotEntries(branch)],
      [
        { data: first.data, timestamp: first.timestamp },
        { data: later.data, timestamp: later.timestamp },
        { data: malformed.data, timestamp: undefined },
      ],
    );
    assert.deepEqual([...snapshotEntries([])], []);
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
