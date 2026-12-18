import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { makeSnapshotEntry, makeState, makeTask } from "../test/helpers/index.js";
import { applyOperations, EMPTY_STATE, type TaskState, validateGraph } from "./model.js";
import {
  decodeSnapshot,
  replayFromBranch,
  snapshotOf,
  TASKS_SNAPSHOT_VERSION,
} from "./persistence.js";
import { LIMITS, TaskError } from "./schema.js";

const SEEDS = [0x12345678, 0xdeadbeef, 0x5eed2026];
const CASES = 360;

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function jsonish(random: () => number, depth = 0): unknown {
  const pick = Math.floor(random() * (depth < 4 ? 9 : 6));
  switch (pick) {
    case 0:
      return null;
    case 1:
      return undefined;
    case 2:
      return random() < 0.5;
    case 3:
      return [NaN, Infinity, -Infinity, -1, 0, 1.5][Math.floor(random() * 6)];
    case 4:
      return `text-${Math.floor(random() * 1000)}`;
    case 5:
      return "";
    case 6:
      return Array.from({ length: Math.floor(random() * 4) }, () => jsonish(random, depth + 1));
    default:
      return { version: jsonish(random, depth + 1), tasks: jsonish(random, depth + 1) };
  }
}

function evolve(state: TaskState, random: () => number): TaskState {
  const task = state.tasks[Math.floor(random() * state.tasks.length)];
  const choice = random();
  if (task && (state.tasks.length >= 10 || choice < 0.25))
    return applyOperations(state, [{ action: "delete", id: task.id }]).state;
  if (task && choice < 0.5) {
    return applyOperations(state, [
      {
        action: "update",
        id: task.id,
        set: {
          status: random() < 0.5 ? "completed" : "in_progress",
          dependsOn: state.tasks
            .filter((other) => Number(other.id) < Number(task.id) && random() < 0.3)
            .map((other) => other.id),
        },
      },
    ]).state;
  }
  return applyOperations(state, [
    {
      action: "create",
      ref: "first",
      task: { subject: "First", description: "Requirements", dependsOn: task ? [task.id] : [] },
    },
    {
      action: "create",
      ref: "second",
      task: { subject: "Second", description: "Requirements", dependsOn: ["first"] },
    },
    {
      action: "update",
      id: "second",
      set: { metadata: { sample: random() }, progress: "Created by ref" },
    },
  ]).state;
}

function mutate(
  input: Record<string, unknown>,
  state: TaskState,
  random: () => number,
  kind: number,
): void {
  const tasks = structuredClone(state.tasks).map((task) => ({ ...task }));
  const first = tasks[0];
  switch (kind % 17) {
    case 0:
      delete input[["version", "tasks", "highWaterMark"][Math.floor(random() * 3)]];
      break;
    case 1:
      input[["version", "tasks", "highWaterMark"][Math.floor(random() * 3)]] = jsonish(random);
      break;
    case 2:
      input.version = TASKS_SNAPSHOT_VERSION + 1;
      break;
    case 3:
      input.type = "other-snapshot";
      break;
    case 4:
      input.tasks = first ? [...tasks, first] : [null];
      break;
    case 5:
      input.tasks = tasks.reverse();
      break;
    case 6:
      if (first) first.dependsOn = [String(state.highWaterMark + 100)];
      input.tasks = tasks;
      break;
    case 7:
      if (first) first.dependsOn = [first.id];
      input.tasks = tasks;
      break;
    case 8:
      if (first && tasks[1]) {
        first.dependsOn = [tasks[1].id];
        tasks[1].dependsOn = [first.id];
      }
      input.tasks = tasks;
      break;
    case 9:
      if (first) first.id = ["abc", "01", "-1", "0"][Math.floor(random() * 4)];
      input.tasks = tasks;
      break;
    case 10:
      input.highWaterMark = Math.max(0, ...state.tasks.map((task) => Number(task.id))) - 1;
      break;
    case 11:
      input.highWaterMark = [1.5, "100", -1, Infinity, NaN][Math.floor(random() * 5)];
      break;
    case 12:
      input.unknown = {};
      break;
    case 13:
      if (first)
        first.subject = first.subject.slice(0, Math.floor(random() * first.subject.length));
      input.tasks = tasks;
      break;
    case 14: {
      let nested: unknown = {};
      for (let depth = 0; depth < LIMITS.jsonDepth + 2; depth++) nested = { nested };
      input.tasks = tasks.map((task) => ({ ...task, metadata: { nested } }));
      break;
    }
    case 15:
      input.toolCallId = "x".repeat(LIMITS.taskJsonChars * 2);
      break;
    case 16:
      if (first)
        input.tasks = [
          {
            ...first,
            [random() < 0.5 ? "dependsOn" : "subject"]: [
              null,
              undefined,
              42,
              [],
              {},
              "x".repeat(LIMITS.taskJsonChars * 2),
              NaN,
            ][Math.floor(random() * 7)],
          },
          ...tasks.slice(1),
        ];
  }
}

function context(seed: number, input: unknown): string {
  return `seed=${seed} input=${inspect(input, { depth: null, maxArrayLength: null, maxStringLength: null, compact: true })}`;
}

function assertState(state: TaskState, message: string): void {
  expect(() => validateGraph(state), message).not.toThrow();
  expect(Number.isSafeInteger(state.highWaterMark) && state.highWaterMark >= 0, message).toBe(true);
  let previous = 0;
  const ids = new Set(state.tasks.map((task) => task.id));
  for (const task of state.tasks) {
    expect(task.id, message).toMatch(/^[1-9][0-9]*$/);
    const id = Number(task.id);
    expect(Number.isSafeInteger(id) && id > previous && id <= state.highWaterMark, message).toBe(
      true,
    );
    expect(Array.isArray(task.dependsOn), message).toBe(true);
    for (const dependency of task.dependsOn) {
      expect(dependency, message).toMatch(/^[1-9][0-9]*$/);
      expect(ids.has(dependency), message).toBe(true);
    }
    previous = id;
  }
}

function attempt(run: () => TaskState): { state: TaskState } | { error: unknown } {
  try {
    return { state: run() };
  } catch (error) {
    return { error };
  }
}

function assertOutcome(result: ReturnType<typeof attempt>, message: string): void {
  if ("state" in result) assertState(result.state, message);
  else expect(result.error, message).toBeInstanceOf(TaskError);
}

describe("seeded persistence fuzzing", () => {
  it.each([
    { name: "duplicate IDs", ids: ["1", "1"], highWaterMark: 1 },
    { name: "descending IDs", ids: ["2", "1"], highWaterMark: 2 },
    { name: "an ID greater than highWaterMark", ids: ["1"], highWaterMark: 0 },
  ])("rejects $name with TaskError", ({ ids, highWaterMark }) => {
    const input = snapshotOf(
      makeState(
        ids.map((id) => makeTask(id)),
        highWaterMark,
      ),
    );
    const result = attempt(() => decodeSnapshot(input));
    expect(result).toHaveProperty("error");
    if ("error" in result) {
      expect(result.error).toBeInstanceOf(TaskError);
      expect(result.error).toMatchObject({ code: "invalid_input", field: "snapshot.tasks.id" });
    }
  });

  for (const seed of SEEDS) {
    it(`round-trips evolving states and rejects corrupt branch history (seed ${seed})`, () => {
      const random = mulberry32(seed);
      let state = EMPTY_STATE;
      let rejected = 0;
      let accepted = 0;
      for (let index = 0; index < CASES; index++) {
        const previous = state;
        state = evolve(state, random);
        const valid = snapshotOf(state);
        const message = context(seed, valid);
        expect(decodeSnapshot(valid), message).toEqual(state);
        accepted++;
        const junk = [
          jsonish(random),
          null,
          123,
          { type: "custom", customType: "another-extension", data: valid },
        ];
        const branch = [makeSnapshotEntry(previous), ...junk, makeSnapshotEntry(state), ...junk];
        expect(replayFromBranch(branch), context(seed, branch)).toEqual(state);
        const mutated: Record<string, unknown> = structuredClone(valid);
        for (let change = 0, count = 1 + Math.floor(random() * 3); change < count; change++) {
          mutate(mutated, state, random, index + change);
        }
        const result = attempt(() => decodeSnapshot(mutated));
        assertOutcome(result, context(seed, mutated));
        if ("error" in result) rejected++;
        const arbitrary = jsonish(random);
        assertOutcome(
          attempt(() => decodeSnapshot(arbitrary)),
          context(seed, arbitrary),
        );
        assertOutcome(
          attempt(() => replayFromBranch([arbitrary, ...branch])),
          context(seed, [arbitrary, ...branch]),
        );
        // Use a separate, known-bad sample so a valid no-op never counts as corruption.
        const corrupted = {
          ...makeSnapshotEntry(state),
          data: { ...valid, version: TASKS_SNAPSHOT_VERSION + 1 },
        };
        for (const input of [
          [...branch, corrupted],
          [corrupted, ...branch],
          [makeSnapshotEntry(previous), corrupted, ...junk, makeSnapshotEntry(state)],
          [
            makeSnapshotEntry(previous),
            { ...makeSnapshotEntry(state), data: mutated },
            makeSnapshotEntry(state),
          ],
        ]) {
          const outcome = attempt(() => replayFromBranch(input));
          assertOutcome(outcome, context(seed, input));
          if (input.includes(corrupted) || "error" in result)
            expect(outcome, context(seed, input)).toHaveProperty("error");
        }
      }
      expect(rejected, `seed=${seed} rejected=${rejected}/${CASES}`).toBeGreaterThan(CASES * 0.6);
      expect(accepted, `seed=${seed} accepted=${accepted}/${CASES}`).toBe(CASES);
    }, 15_000);

    // With valid task 1 and highWaterMark=0, both decode and replay must throw TaskError.
    it(`rejects task IDs that are unordered or exceed highWaterMark with TaskError (seed ${seed})`, () => {
      const input = snapshotOf(makeState([makeTask("1")], 0));
      const branch = [{ ...makeSnapshotEntry(EMPTY_STATE), data: input }];
      const errors = [
        attempt(() => decodeSnapshot(input)),
        attempt(() => replayFromBranch(branch)),
      ];
      for (const result of errors) {
        expect(result, context(seed, input)).toHaveProperty("error");
        if ("error" in result) {
          expect(result.error, context(seed, input)).toBeInstanceOf(TaskError);
          expect(result.error, context(seed, input)).toMatchObject({
            code: "invalid_input",
            field: "snapshot.tasks.id",
          });
        }
      }
    });
  }
});
