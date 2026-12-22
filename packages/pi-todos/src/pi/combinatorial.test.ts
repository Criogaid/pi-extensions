import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeSnapshotEntry, makeState, makeTask } from "../fixtures.testing.ts";
import { applyOperations, openBlockers, readTasks } from "./model.ts";
import { replayFromBranch } from "./persistence.ts";
import { TASK_STATUSES } from "./schema.ts";

const cases = TASK_STATUSES.flatMap((from) =>
  [...TASK_STATUSES, undefined].map((to) => ({ from, to })),
);
describe("transitions, graph projections, and restoration", () => {
  for (const { from, to } of cases) {
    const deleted = to === undefined;
    it(deleted ? `deletes from ${from}` : `${from} to ${to}`, () => {
      const state = makeState([
        makeTask("1", {
          status: from,
          ...(from === "skipped" && { skipReason: "Original reason" }),
          metadata: { _internal: true },
        }),
        makeTask("2", { dependsOn: ["1"] }),
      ]);
      const { state: final, result } = applyOperations(state, [
        deleted
          ? { action: "delete", id: "1" }
          : {
              action: "update",
              id: "1",
              set: {
                status: to,
                ...(to === "skipped" && from !== "skipped" && { skipReason: "Out of scope" }),
              },
            },
      ]);
      const blocks = !deleted && (to === "pending" || to === "in_progress");
      assert.deepEqual(
        openBlockers(final, final.tasks[final.tasks.length - 1]),
        blocks ? ["1"] : [],
      );
      assert.deepEqual(
        result.active.tasks.map((task) => task.id),
        blocks ? ["1", "2"] : ["2"],
      );
      assert.equal(result.nextReady?.id, blocks ? (to === "pending" ? "1" : undefined) : "2");
      const all = readTasks(final, { scope: "all" });
      assert.deepEqual(
        all.tasks.map((task) => task.status),
        deleted ? ["pending"] : [to, "pending"],
      );
      assert.deepEqual(
        replayFromBranch([makeSnapshotEntry(state), makeSnapshotEntry(final)]),
        final,
      );
    });
  }
});
