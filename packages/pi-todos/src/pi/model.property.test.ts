import "../setup.testing.ts";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { describe, it } from "node:test";
import { applyOperations, EMPTY_STATE, type TaskState, validateGraph } from "./model.ts";
import {
  parseWrite,
  TASK_STATUSES,
  TaskError,
  type TaskOperation,
  type TaskPatch,
} from "./schema.ts";

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

describe("seeded task transition properties", () => {
  for (const seed of [0x12345678, 0xdeadbeef, 0xc0ffee]) {
    it(`preserves invariants across evolving batches (seed ${seed})`, () => {
      const random = mulberry32(seed);
      const integer = (limit: number) => Math.floor(random() * limit);
      const pick = <T>(values: readonly T[]): T => values[integer(values.length)];
      const refs = ["a", "b", "c", "d"];
      const batchCount = 400;
      let state: TaskState = structuredClone(EMPTY_STATE);
      let accepted = 0;
      let succeeded = 0;
      let rejected = 0;
      let unchanged = 0;

      for (let iteration = 0; iteration < batchCount; iteration++) {
        const ids = state.tasks.map((task) => task.id);
        const safe = random() < 0.65;
        const target = () =>
          safe && ids.length > 0
            ? pick(ids)
            : pick([...ids, ...refs, "999999", "missing", "!invalid"]);
        const dependencies = () =>
          Array.from(new Set(Array.from({ length: integer(4) }, () => target())));
        const batch = Array.from({ length: 1 + integer(8) }, (_, index) => {
          const action = ids.length === 0 && safe ? 0 : integer(3);
          if (action === 0) {
            const ref = !safe && random() < 0.7 ? pick(refs) : undefined;
            const status = pick(TASK_STATUSES);
            return {
              action: "create",
              ...(ref !== undefined && { ref }),
              task: {
                subject: `Task ${iteration}/${index}`,
                description: "Generated task",
                status,
                ...(status === "skipped" && { skipReason: "Generated reason" }),
                dependsOn: safe ? [] : dependencies(),
              },
            };
          }
          if (action === 2) return { action: "delete", id: target() };
          const set: TaskPatch = {};
          if (random() < 0.5) set.status = pick(TASK_STATUSES);
          if (random() < 0.5) set.progress = pick([null, "Working", "Verified"]);
          if (iteration % 3 === 0) set.skipReason = "Generated reason";
          if (iteration % 5 === 0) set.skipReason = null;
          if (random() < 0.5) set.dependsOn = safe ? [] : dependencies();
          return { action: "update", id: target(), set };
        });
        const message = `seed=${seed} iteration=${iteration} batch=${JSON.stringify(batch)} state=${JSON.stringify(state)}`;
        let operations: TaskOperation[];
        try {
          operations = parseWrite({ operations: batch }).operations;
        } catch (error) {
          assert.ok(error instanceof TaskError, message);
          continue;
        }
        accepted++;
        const before = structuredClone(state);
        const run = () => {
          try {
            return { ok: true as const, value: applyOperations(state, operations) };
          } catch (error) {
            assert.ok(error instanceof TaskError, message);
            return { ok: false as const, error };
          }
        };
        const first = run();
        assert.deepEqual(state, before, message);
        const second = run();
        assert.deepEqual(state, before, message);
        assert.deepEqual(second, first, message);
        if (!first.ok) {
          rejected++;
          continue;
        }
        succeeded++;
        const { state: next, result } = first.value;
        assert.doesNotThrow(() => validateGraph(next), message);
        const nextIds = next.tasks.map((task) => task.id);
        assert.equal(new Set(nextIds).size, nextIds.length, message);
        for (const [index, task] of next.tasks.entries()) {
          assert.match(task.id, /^[1-9][0-9]*$/, message);
          assert.ok(Number(task.id) > (index === 0 ? 0 : Number(nextIds[index - 1])), message);
          assert.equal(Object.hasOwn(task, "skipReason"), task.status === "skipped", message);
          for (const dependency of task.dependsOn) {
            assert.match(dependency, /^[1-9][0-9]*$/, message);
            assert.ok(nextIds.includes(dependency), message);
            assert.notEqual(dependency, task.id, message);
          }
        }
        assert.ok(next.highWaterMark >= Math.max(0, ...nextIds.map(Number)), message);
        assert.ok(next.highWaterMark >= before.highWaterMark, message);
        assert.equal(result.outcomes.length, operations.length, message);
        for (const [index, operation] of operations.entries()) {
          if (operation.action === "create") {
            assert.equal(result.outcomes[index].action, "create", message);
            assert.equal(result.outcomes[index].ref, operation.ref, message);
          }
        }
        assert.equal(result.changed, !isDeepStrictEqual(next, before), message);
        if (!result.changed) unchanged++;
        state = next;
      }
      const coverage = `seed=${seed} batches=${batchCount} accepted=${accepted} succeeded=${succeeded} rejected=${rejected} unchanged=${unchanged}`;
      assert.ok(accepted / batchCount > 0.5, coverage);
      assert.ok(succeeded > 50, coverage);
      assert.ok(rejected > 0, coverage);
      assert.ok(unchanged > 0, coverage);
    });
  }

  for (const seed of [0x12345678, 0xdeadbeef, 0xc0ffee]) {
    it(`accepts valid batches and matches the reference model (seed ${seed})`, () => {
      const random = mulberry32(seed);
      const integer = (limit: number) => Math.floor(random() * limit);
      const pick = <T>(values: readonly T[]): T => values[integer(values.length)];
      type Row = {
        id: string;
        subject: string;
        status: (typeof TASK_STATUSES)[number];
        progress: string | undefined;
        skipReason: string | undefined;
        owner: string | undefined;
        dependsOn: string[];
      };
      let expected: Row[] = [];
      let highWaterMark = 0;
      let state: TaskState = structuredClone(EMPTY_STATE);
      for (let iteration = 0; iteration < 100; iteration++) {
        const refs = new Map<string, string>();
        const originalIds = new Set(expected.map((task) => task.id));
        const operations: TaskOperation[] = [];
        const outcomes: { action: string; id: string; released?: string[] }[] = [];
        const resolve = (entry: string): string => refs.get(entry) ?? entry;
        // The independent array model tracks each operation's result. The generator targets only live entries.
        const append = (operation: TaskOperation) => {
          operations.push(operation);
          if (operation.action === "create") {
            const id = String(++highWaterMark);
            const task = operation.task;
            expected.push({
              id,
              subject: task.subject,
              status: task.status ?? "pending",
              progress: task.progress ?? undefined,
              skipReason: task.skipReason ?? undefined,
              owner: task.owner ?? undefined,
              dependsOn: (task.dependsOn ?? []).map(resolve),
            });
            if (operation.ref !== undefined) refs.set(operation.ref, id);
            outcomes.push({ action: "create", id });
            return;
          }
          const id = resolve(operation.id);
          if (operation.action === "delete") {
            const released: string[] = [];
            for (const task of expected) {
              if (
                task.dependsOn.includes(id) &&
                !outcomes.some((outcome) => outcome.released?.includes(task.id))
              ) {
                released.push(task.id);
              }
              task.dependsOn = task.dependsOn.filter((dependency) => dependency !== id);
            }
            expected = expected.filter((task) => task.id !== id);
            outcomes.push({ action: "delete", id, ...(released.length ? { released } : {}) });
          } else {
            for (const task of expected) {
              if (task.id !== id) continue;
              if (operation.set.subject !== undefined) task.subject = operation.set.subject;
              if (operation.set.status !== undefined) task.status = operation.set.status;
              if (operation.set.progress !== undefined)
                task.progress = operation.set.progress ?? undefined;
              if (operation.set.skipReason !== undefined)
                task.skipReason = operation.set.skipReason ?? undefined;
              if (task.status !== "skipped") task.skipReason = undefined;
              if (operation.set.dependsOn !== undefined)
                task.dependsOn = operation.set.dependsOn.map(resolve);
            }
            outcomes.push({ action: "update", id });
          }
        };
        const addresses = () => [
          ...expected.filter((task) => originalIds.has(task.id)).map((task) => task.id),
          ...[...refs]
            .filter(([, id]) => expected.some((task) => task.id === id))
            .map(([ref]) => ref),
        ];
        // Dependencies point to lower IDs. Filtering preserves the random order without duplicating edges.
        const dependencies = (target: number) => {
          const candidates = addresses().filter((entry) => Number(resolve(entry)) < target);
          const selected: string[] = [];
          while (candidates.length && selected.length < 4 && random() < 0.8) {
            selected.push(candidates.splice(integer(candidates.length), 1)[0]);
          }
          return selected;
        };
        for (let index = 0; index < 8; index++) {
          const targets = addresses();
          const action = targets.length ? integer(3) : 0;
          if (action === 0) {
            const ref = random() < 0.7 ? `r${index}` : undefined;
            const status = pick(TASK_STATUSES);
            append({
              action: "create",
              ...(ref !== undefined && { ref }),
              task: {
                subject: `Task ${iteration}/${index}`,
                description: "Generated task",
                status,
                ...(status === "skipped" && { skipReason: `Skip create ${iteration}/${index}` }),
                ...(index % 3 === 0 && { owner: "agent" }),
                dependsOn: dependencies(highWaterMark + 1),
              },
            });
          } else {
            const id = pick(targets);
            if (action === 1) {
              const status = pick(TASK_STATUSES);
              const current = expected.find((task) => task.id === resolve(id));
              assert.ok(current);
              append({
                action: "update",
                id,
                set: {
                  subject: `Updated ${iteration}/${index}`,
                  status,
                  ...(status === "skipped" &&
                    current.status !== "skipped" && {
                      skipReason: `Skip update ${iteration}/${index}`,
                    }),
                  ...(index % 2 === 0 && { progress: index % 4 === 0 ? "Working" : null }),
                  dependsOn: dependencies(Number(current.id)),
                },
              });
            } else {
              append({ action: "delete", id });
            }
          }
        }
        // Each batch keeps a ref dependency and deletes a different task with multiple dependents.
        append({ action: "create", ref: "root", task: { subject: "Root", description: "Root" } });
        append({
          action: "create",
          ref: "middle",
          task: { subject: "Middle", description: "Middle", dependsOn: ["root"] },
        });
        append({
          action: "create",
          ref: "leaf",
          task: { subject: "Leaf", description: "Leaf", dependsOn: ["middle", "root"] },
        });
        const leafStatus = pick(TASK_STATUSES);
        append({
          action: "update",
          id: "leaf",
          set: {
            status: leafStatus,
            ...(leafStatus === "skipped" && { skipReason: "Leaf no longer needed" }),
            dependsOn: ["root", "middle"],
          },
        });
        append({ action: "delete", id: "root" });
        const message = `seed=${seed} iteration=${iteration} batch=${JSON.stringify(operations)}`;
        const batch = parseWrite({ operations }).operations;
        assert.doesNotThrow(() => applyOperations(state, batch), message);
        const actual = applyOperations(state, batch);
        assert.deepEqual(
          actual.state.tasks.map(
            ({ id, subject, status, progress, skipReason, owner, dependsOn }) => ({
              id,
              subject,
              status,
              progress,
              skipReason,
              owner,
              dependsOn,
            }),
          ),
          expected,
          message,
        );
        assert.equal(actual.state.highWaterMark, highWaterMark, message);
        assert.deepEqual(
          actual.result.outcomes.map(({ action, id, released }) => ({
            action,
            id,
            ...(released !== undefined && { released }),
          })),
          outcomes,
          message,
        );
        state = actual.state;
      }
    });
  }
});
