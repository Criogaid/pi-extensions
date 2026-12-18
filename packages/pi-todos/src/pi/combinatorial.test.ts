import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeSnapshotEntry, makeState, makeTask } from "../fixtures.testing.ts";
import { applyOperations, openBlockers, readTasks } from "./model.ts";
import { replayFromBranch } from "./persistence.ts";
import { TASK_STATUSES } from "./schema.ts";

const cases = TASK_STATUSES.flatMap((from) =>
  TASK_STATUSES.flatMap((to) => [false, true].map((deleted) => ({ from, to, deleted }))),
);
describe("transitions, graph projections, and restoration", () => {
  for (const { from, to, deleted } of cases) {
    it(`${from} to ${to}, deleted=${deleted}`, () => {
      const state = makeState([
        makeTask("1", { status: from, metadata: { _internal: true } }),
        makeTask("2", { dependsOn: ["1"] }),
      ]);
      const final = applyOperations(state, [
        deleted
          ? { action: "delete", id: "1" }
          : { action: "update", id: "1", set: { status: to } },
      ]).state;
      assert.deepEqual(
        openBlockers(final, final.tasks[final.tasks.length - 1]),
        deleted || to === "completed" ? [] : ["1"],
      );
      assert.equal(readTasks(final, { scope: "all" }).tasks.length, deleted ? 1 : 2);
      assert.deepEqual(
        replayFromBranch([makeSnapshotEntry(state), makeSnapshotEntry(final)]),
        final,
      );
    });
  }
});
