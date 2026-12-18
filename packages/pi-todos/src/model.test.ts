import { describe, expect, it } from "vitest";
import { makeState, makeTask } from "../test/helpers/index.js";
import {
  activeTasks,
  applyOperations,
  EMPTY_STATE,
  openBlockers,
  panelTasks,
  readTasks,
  summarizeTasks,
  validateGraph,
} from "./model.js";
import { LIMITS, parseWrite, TASK_STATUSES, TaskError, type TaskOperation } from "./schema.js";

const create = (subject: string) => ({
  action: "create" as const,
  task: { subject, description: `Requirements for ${subject}` },
});
describe("atomic task transitions", () => {
  it("completes, starts, and creates together with final-state hints", () => {
    const original = makeState([
      makeTask("1", { status: "in_progress" }),
      makeTask("2", { dependsOn: ["1"] }),
    ]);
    const before = structuredClone(original);
    const result = applyOperations(original, [
      { action: "update", id: "1", set: { status: "completed", progress: "Verified" } },
      { action: "update", id: "2", set: { status: "in_progress" } },
      create("Follow-up"),
    ]);
    expect(original).toEqual(before);
    expect(result.state.tasks.map((task) => task.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(result.result.nextReady?.id).toBe("3");
    expect(result.result.active.tasks.map((task) => task.id)).toEqual(["2", "3"]);
    expect(result.state.tasks[0].description).toBe(original.tasks[0].description);
  });
  it("rolls back earlier operations and allocated IDs on a middle failure", () => {
    const state = makeState([makeTask()]);
    expect(() =>
      applyOperations(state, [
        create("New"),
        { action: "update", id: "99", set: {} },
        create("Later"),
      ]),
    ).toThrow(TaskError);
    expect(state.tasks).toHaveLength(1);
    expect(applyOperations(state, [create("Retry")]).result.outcomes[0].id).toBe("2");
  });
  it("rejects references to IDs allocated in the same request and updates after deletion", () => {
    expect(() =>
      applyOperations(EMPTY_STATE, [create("First"), { action: "update", id: "1", set: {} }]),
    ).toThrow(TaskError);
    expect(() =>
      applyOperations(EMPTY_STATE, [
        create("First"),
        { action: "create", task: { subject: "Next", description: "Details", dependsOn: ["1"] } },
      ]),
    ).toThrow(TaskError);
    expect(() =>
      applyOperations(makeState([makeTask()]), [
        { action: "delete", id: "1" },
        { action: "update", id: "1", set: {} },
      ]),
    ).toThrow(TaskError);
  });
  it("replaces dependencies, accepts final graph repairs, and rejects unresolved cycles", () => {
    const state = makeState([makeTask("1", { dependsOn: ["2"] }), makeTask("2"), makeTask("3")]);
    const ops = [{ action: "update" as const, id: "2", set: { dependsOn: ["1"] } }];
    expect(() => applyOperations(state, ops)).toThrow(TaskError);
    const final = applyOperations(state, [
      ...ops,
      { action: "update", id: "1", set: { dependsOn: ["3"] } },
    ]).state;
    expect(final.tasks.map((task) => task.dependsOn)).toEqual([["3"], ["1"], []]);
    for (const dependsOn of [["1"], ["99"]])
      expect(() =>
        applyOperations(state, [{ action: "update", id: "1", set: { dependsOn } }]),
      ).toThrow(TaskError);
  });
  it("replaces metadata and clears optional fields without erasing requirements", () => {
    const state = makeState([
      makeTask("1", { metadata: { old: true }, owner: "agent", progress: "Old" }),
    ]);
    const changed = applyOperations(state, [
      {
        action: "update",
        id: "1",
        set: { metadata: { value: null, _internal: true }, owner: null, progress: "New" },
      },
    ]).state;
    expect(changed.tasks[0]).toMatchObject({
      metadata: { value: null, _internal: true },
      progress: "New",
      description: "Details 1",
    });
    expect(changed.tasks[0]).not.toHaveProperty("owner");
    expect(activeTasks(changed)).toHaveLength(1);
    expect(
      applyOperations(changed, [{ action: "update", id: "1", set: { metadata: null } }]).state
        .tasks[0],
    ).not.toHaveProperty("metadata");
  });
  it("recognizes net no-ops including reordered metadata keys", () => {
    const state = makeState([makeTask("1", { metadata: { a: 1, b: 2 } })]);
    const result = applyOperations(state, [
      { action: "update", id: "1", set: { status: "completed" } },
      { action: "update", id: "1", set: { status: "pending", metadata: { b: 2, a: 1 } } },
    ]);
    expect(result.state).toBe(state);
    expect(result.result.changed).toBe(false);
  });
  it("deletes references without reusing IDs and rejects exhausted IDs", () => {
    const state = makeState([makeTask("1"), makeTask("2", { dependsOn: ["1"] })]);
    const final = applyOperations(state, [{ action: "delete", id: "1" }]).state;
    expect(final.tasks[0].dependsOn).toEqual([]);
    expect(applyOperations(final, [create("New")]).result.outcomes[0].id).toBe("3");
    expect(() =>
      applyOperations(makeState([], Number.MAX_SAFE_INTEGER), [create("Overflow")]),
    ).toThrow(TaskError);
  });
  it("reports released dependents in task order when deleting by ID", () => {
    const original = makeState([
      makeTask("1"),
      makeTask("3", { dependsOn: ["1", "4"] }),
      makeTask("2", { dependsOn: ["1"] }),
      makeTask("4"),
    ]);
    const { state, result } = applyOperations(original, [{ action: "delete", id: "1" }]);
    expect(result.outcomes).toEqual([
      { action: "delete", id: "1", changed: true, released: ["3", "2"] },
    ]);
    expect(state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn }))).toEqual([
      { id: "3", dependsOn: ["4"] },
      { id: "2", dependsOn: [] },
      { id: "4", dependsOn: [] },
    ]);
  });
  it("omits released when deleting a task with no dependents", () => {
    const { result } = applyOperations(makeState([makeTask()]), [{ action: "delete", id: "1" }]);
    expect(result.outcomes).toEqual([{ action: "delete", id: "1", changed: true }]);
    expect(result.outcomes[0]).not.toHaveProperty("released");
  });
  it("reports a shared dependent only on the first delete in a batch", () => {
    const original = makeState([
      makeTask("1"),
      makeTask("2"),
      makeTask("3", { dependsOn: ["1", "2"] }),
    ]);
    const { state, result } = applyOperations(original, [
      { action: "delete", id: "1" },
      { action: "delete", id: "2" },
    ]);
    expect(result.outcomes).toStrictEqual([
      { action: "delete", id: "1", changed: true, released: ["3"] },
      { action: "delete", id: "2", changed: true },
    ]);
    expect(state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn }))).toEqual([
      { id: "3", dependsOn: [] },
    ]);
  });
  it("reports a dependent unique to the second delete in the same batch", () => {
    const original = makeState([
      makeTask("1"),
      makeTask("2"),
      makeTask("3", { dependsOn: ["1", "2"] }),
      makeTask("4", { dependsOn: ["2"] }),
    ]);
    const { result } = applyOperations(original, [
      { action: "delete", id: "1" },
      { action: "delete", id: "2" },
    ]);
    expect(result.outcomes).toEqual([
      { action: "delete", id: "1", changed: true, released: ["3"] },
      { action: "delete", id: "2", changed: true, released: ["4"] },
    ]);
  });
  it("reports a shared dependent again in a separate batch", () => {
    const original = makeState([
      makeTask("1"),
      makeTask("2"),
      makeTask("3", { dependsOn: ["1", "2"] }),
    ]);
    const first = applyOperations(original, [{ action: "delete", id: "1" }]);
    const second = applyOperations(first.state, [{ action: "delete", id: "2" }]);
    expect(first.result.outcomes).toEqual([
      { action: "delete", id: "1", changed: true, released: ["3"] },
    ]);
    expect(second.result.outcomes).toEqual([
      { action: "delete", id: "2", changed: true, released: ["3"] },
    ]);
  });
  it("reports exactly one released entry per dependent in a batch with many shared prerequisites", () => {
    const prerequisiteIds = Array.from({ length: LIMITS.operations }, (_, index) =>
      String(index + 1),
    );
    const dependentCount = 100;
    const dependents = Array.from({ length: dependentCount }, (_, index) =>
      makeTask(String(prerequisiteIds.length + index + 1), { dependsOn: prerequisiteIds }),
    );
    const original = makeState([...prerequisiteIds.map((id) => makeTask(id)), ...dependents]);
    const { result } = applyOperations(
      original,
      prerequisiteIds.map((id) => ({ action: "delete", id })),
    );
    const released = result.outcomes.flatMap((outcome) => outcome.released ?? []);
    expect(released).toHaveLength(dependentCount);
    expect(new Set(released)).toEqual(new Set(dependents.map((task) => task.id)));
  });
  it.each(TASK_STATUSES.flatMap((from) => TASK_STATUSES.map((to) => ({ from, to }))))(
    "allows $from to $to",
    ({ from, to }) => {
      const state = makeState([
        makeTask("1", { status: from }),
        makeTask("2", { dependsOn: ["1"], status: "completed" }),
      ]);
      const final = applyOperations(state, [
        { action: "update", id: "1", set: { status: to } },
      ]).state;
      expect(final.tasks[0].status).toBe(to);
      expect(final.tasks[1].status).toBe("completed");
      expect(openBlockers(final, final.tasks[1])).toEqual(to === "completed" ? [] : ["1"]);
    },
  );
});
describe("graph validation", () => {
  it.each(["99", "1"])("rejects prerequisite %s before cycle detection", (id) => {
    const state = makeState([makeTask("1", { dependsOn: [id] })]);
    expect(() => validateGraph(state)).toThrow(TaskError);
    expect(() => validateGraph(state)).toThrow(
      expect.objectContaining({
        code: "invalid_graph",
        id: "1",
        field: "dependsOn",
        message:
          "dependsOn: prerequisites must exist and differ from the task. Task state unchanged.",
      }),
    );
  });
  it("rejects a genuine cycle with the cycle diagnostic", () => {
    const state = makeState([
      makeTask("1", { dependsOn: ["2"] }),
      makeTask("2", { dependsOn: ["1"] }),
    ]);
    expect(() => validateGraph(state)).toThrow(TaskError);
    expect(() => validateGraph(state)).toThrow(
      expect.objectContaining({
        code: "invalid_graph",
        field: "dependsOn",
        message:
          "dependsOn: dependencies must not contain a cycle; tasks that cannot be ordered: 1, 2. Task state unchanged.",
      }),
    );
  });
  it("lists cycle dependents in task order and excludes unrelated acyclic tasks", () => {
    const state = makeState([
      makeTask("1", { dependsOn: ["2"] }),
      makeTask("2", { dependsOn: ["1"] }),
      makeTask("3", { dependsOn: ["1"] }),
      makeTask("4"),
    ]);
    expect(() => validateGraph(state)).toThrow(TaskError);
    expect(() => validateGraph(state)).toThrow(
      expect.objectContaining({
        code: "invalid_graph",
        field: "dependsOn",
        message:
          "dependsOn: dependencies must not contain a cycle; tasks that cannot be ordered: 1, 2, 3. Task state unchanged.",
      }),
    );
  });
  it.each([10, 11, 14])("bounds the diagnostic for a %i-task ring", (count) => {
    const state = makeState(
      Array.from({ length: count }, (_, i) =>
        makeTask(String(i + 1), { dependsOn: [String(((i + 1) % count) + 1)] }),
      ),
    );
    expect(() => validateGraph(state)).toThrow(TaskError);
    expect(() => validateGraph(state)).toThrow(
      expect.objectContaining({
        code: "invalid_graph",
        field: "dependsOn",
        message:
          "dependsOn: dependencies must not contain a cycle; tasks that cannot be ordered: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10" +
          (count === 10 ? "" : count === 11 ? ", and 1 more" : ", and 4 more") +
          ". Task state unchanged.",
      }),
    );
  });
});

describe("bounded shared views", () => {
  it.each(["active", "all"] as const)(
    "includes a continuation only when %s tasks remain",
    (scope) => {
      for (const count of [0, 1, LIMITS.summaryItems, LIMITS.summaryItems + 1]) {
        const state = makeState(Array.from({ length: count }, (_, i) => makeTask(String(i + 1))));
        const page = summarizeTasks(state, { scope });
        expect(page.tasks).toHaveLength(Math.min(count, LIMITS.summaryItems));
        if (count > LIMITS.summaryItems) {
          expect(page).toHaveProperty("nextAfterId", String(LIMITS.summaryItems));
          const last = summarizeTasks(state, { scope, afterId: page.nextAfterId });
          expect(last.tasks.map((task) => task.id)).toEqual([String(count)]);
          expect(last).toMatchObject({ total: count, omitted: 0 });
          expect(last).not.toHaveProperty("nextAfterId");
        } else {
          expect(page).not.toHaveProperty("nextAfterId");
        }
      }
    },
  );
  it("includes a summary that exactly fills the serialized character budget", () => {
    const tasks = Array.from({ length: 5 }, (_, i) =>
      makeTask(String(i + 1), { subject: `x${"\0".repeat(LIMITS.subjectChars - 1)}` }),
    );
    const last = makeTask("6", { subject: "x" });
    const unpadded = readTasks(makeState([...tasks, last]), {});
    const padding = LIMITS.summaryChars - JSON.stringify(unpadded).length;
    const escapedNulLength = JSON.stringify("\0").length - 2;
    const subject =
      "x".repeat(1 + (padding % escapedNulLength)) +
      "\0".repeat(Math.floor(padding / escapedNulLength));
    const page = readTasks(makeState([...tasks, { ...last, subject }]), {});
    expect(page.tasks.map((task) => task.id)).toEqual([...tasks, last].map((task) => task.id));
    expect(JSON.stringify(page)).toHaveLength(LIMITS.summaryChars);
  });
  it("preserves owner presence in read and write summaries", () => {
    const state = makeState([makeTask("1", { owner: "agent" }), makeTask("2")]);
    const page = summarizeTasks(state);
    expect(page.tasks[0]).toHaveProperty("owner", "agent");
    expect(page.tasks[1]).not.toHaveProperty("owner");
    const { result } = applyOperations(state, [
      { action: "update", id: "1", set: { progress: "Started" } },
    ]);
    expect(result.active.tasks[0]).toHaveProperty("owner", "agent");
    expect(result.active.tasks[1]).not.toHaveProperty("owner");
    expect(result.nextReady).toMatchObject({ id: "2" });
    expect(result.nextReady).not.toHaveProperty("owner");
  });
  it("hides completed-only panels but retains readable and reopenable tasks", () => {
    const state = makeState([makeTask("1", { status: "completed" })]);
    expect(panelTasks(state)).toEqual([]);
    expect(readTasks(state, {}).tasks).toEqual([]);
    expect(readTasks(state, { scope: "all" }).tasks).toHaveLength(1);
    expect(
      panelTasks(
        applyOperations(state, [{ action: "update", id: "1", set: { status: "in_progress" } }])
          .state,
      ),
    ).toHaveLength(1);
  });
  it("paginates by numeric creation ID without losing or duplicating tasks", () => {
    const state = makeState(
      Array.from({ length: LIMITS.summaryItems + 3 }, (_, i) => makeTask(String(i + 1))),
    );
    const first = readTasks(state, {});
    if (first.view !== "summary") throw new Error("expected summary");
    const second = readTasks(state, { afterId: first.nextAfterId });
    expect([...first.tasks, ...second.tasks].map((task) => task.id)).toEqual(
      state.tasks.map((task) => task.id),
    );
  });
  it("returns complete detail records with explicit continuation under the output budget", () => {
    const state = makeState(
      Array.from({ length: LIMITS.selectedIds }, (_, i) =>
        makeTask(String(i + 1), {
          description: "x".repeat(LIMITS.descriptionChars),
          progress: "y".repeat(LIMITS.progressChars),
        }),
      ),
    );
    const requested = [...state.tasks].reverse();
    let ids = requested.map((task) => task.id);
    const found = [];
    while (ids.length) {
      const page = readTasks(state, { view: "details", ids });
      if (page.view !== "details") throw new Error("expected details");
      expect(page.tasks.length).toBeGreaterThan(0);
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(LIMITS.outputChars);
      found.push(...page.tasks);
      ids = page.nextIds;
    }
    expect(found.map(({ blockedBy: _blockedBy, ...task }) => task)).toEqual(requested);
    expect(() => readTasks(state, { view: "details", ids: ["99"] })).toThrow(TaskError);
  });
  it("rejects a task whose encoded contents exceed the record budget", () => {
    const input = parseWrite({
      operations: [
        { action: "create", task: { subject: "Big", description: "\u0000x".repeat(3000) } },
      ],
    });
    expect(() => applyOperations(EMPTY_STATE, input.operations)).toThrow(TaskError);
  });
});

it("does not expose mutable state through detail results", () => {
  const state = makeState([makeTask("1", { metadata: { value: true } })]);
  const page = readTasks(state, { view: "details", ids: ["1"] });
  if (page.view !== "details") throw new Error("expected details");
  page.tasks[0].dependsOn.push("99");
  if (page.tasks[0].metadata) page.tasks[0].metadata.value = false;
  expect(state.tasks[0]).toMatchObject({ dependsOn: [], metadata: { value: true } });
});

describe("batch-local task refs", () => {
  it("updates a task created earlier by ref and echoes refs only for creates", () => {
    const { state, result } = applyOperations(EMPTY_STATE, [
      { ...create("Build"), ref: "Build" },
      { action: "update", id: "Build", set: { status: "in_progress", progress: "Started" } },
      create("Follow-up"),
    ]);
    expect(state.tasks[0]).toMatchObject({ id: "1", status: "in_progress", progress: "Started" });
    expect(result.outcomes).toEqual([
      { action: "create", id: "1", changed: true, ref: "Build" },
      { action: "update", id: "1", changed: true },
      { action: "create", id: "2", changed: true },
    ]);
  });

  it("deletes by ref and removes the target from other tasks' dependencies", () => {
    const original = makeState([makeTask()]);
    const before = structuredClone(original);
    const { state, result } = applyOperations(original, [
      { ...create("Build"), ref: "Build" },
      { action: "update", id: "1", set: { dependsOn: ["Build"] } },
      { action: "create", task: { subject: "Next", description: "Details", dependsOn: ["Build"] } },
      { action: "delete", id: "Build" },
    ]);
    expect(state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn }))).toEqual([
      { id: "1", dependsOn: [] },
      { id: "3", dependsOn: [] },
    ]);
    expect(result.outcomes).toEqual([
      { action: "create", id: "2", changed: true, ref: "Build" },
      { action: "update", id: "1", changed: true },
      { action: "create", id: "3", changed: true },
      { action: "delete", id: "2", changed: true, released: ["1", "3"] },
    ]);
    expect(original).toEqual(before);
  });

  it.each([
    { action: "update", id: "Later", set: {} },
    { action: "delete", id: "Later" },
    { action: "update", id: "Unknown", set: {} },
    { action: "delete", id: "Unknown" },
  ] as const)("rejects unresolved $action target $id atomically", (operation) => {
    const original = makeState([makeTask()]);
    const before = structuredClone(original);
    try {
      applyOperations(original, [
        { action: "update", id: "1", set: { progress: "Changed" } },
        { ...create("Earlier"), ref: "Earlier" },
        operation,
        { ...create("Later"), ref: "Later" },
      ]);
      expect.fail("expected unresolved target rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(TaskError);
      expect(error).toMatchObject({
        code: "not_found",
        field: "id",
        operationIndex: 2,
        message: expect.stringContaining("must be created earlier"),
      });
      expect(error).toHaveProperty("id", undefined);
      expect(error).toHaveProperty("message", expect.not.stringContaining("give its create a ref"));
      expect(JSON.parse(JSON.stringify(error))).not.toHaveProperty("id");
    }
    expect(original).toEqual(before);
    expect(applyOperations(original, [create("Retry")]).result.outcomes[0].id).toBe("2");
  });

  it.each<{ operation: TaskOperation; field: string }>([
    { operation: { action: "update", id: "a", set: { status: "completed" } }, field: "id" },
    { operation: { action: "delete", id: "a" }, field: "id" },
    {
      operation: {
        action: "create",
        ref: "b",
        task: { subject: "Next", description: "Details", dependsOn: ["a"] },
      },
      field: "dependsOn",
    },
    { operation: { action: "update", id: "1", set: { dependsOn: ["a"] } }, field: "dependsOn" },
  ])(
    "rejects $operation.action referencing a ref deleted earlier in the batch atomically",
    ({ operation, field }) => {
      const original = makeState([makeTask()]);
      const before = structuredClone(original);
      try {
        applyOperations(original, [
          { ...create("Build"), ref: "a" },
          { action: "delete", id: "a" },
          operation,
          { action: "update", id: "1", set: { dependsOn: [] } },
        ]);
        expect.fail("expected deleted ref rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(TaskError);
        expect(error).toMatchObject({
          code: "not_found",
          field,
          operationIndex: 2,
          message: expect.stringContaining('ref "a" names a task already deleted in this request'),
        });
        expect(error).toHaveProperty("id", undefined);
        expect(JSON.parse(JSON.stringify(error))).not.toHaveProperty("id");
      }
      expect(original).toEqual(before);
    },
  );

  it.each<{ operation: TaskOperation; field: string }>([
    { operation: { action: "update", id: "1", set: {} }, field: "id" },
    {
      operation: {
        action: "create",
        task: { subject: "Next", description: "Details", dependsOn: ["1"] },
      },
      field: "dependsOn",
    },
  ])(
    "preserves the numeric error and ref hint when $field references an ID deleted earlier in the batch",
    ({ operation, field }) => {
      expect(() =>
        applyOperations(makeState([makeTask()]), [{ action: "delete", id: "1" }, operation]),
      ).toThrow(
        expect.objectContaining({
          code: "not_found",
          field,
          operationIndex: 1,
          id: "1",
          message: expect.stringContaining(
            "ID must exist before this request and not have been deleted; to target a task created in this request, give its create a ref and use that",
          ),
        }),
      );
    },
  );

  it("rejects a guessed numeric update target even when its task has a ref", () => {
    const original = makeState([makeTask()]);
    const before = structuredClone(original);
    expect(() =>
      applyOperations(original, [
        { ...create("Build"), ref: "Build" },
        { action: "update", id: "2", set: { status: "completed" } },
      ]),
    ).toThrow(
      expect.objectContaining({
        code: "not_found",
        field: "id",
        operationIndex: 1,
        id: "2",
        message: expect.stringContaining("give its create a ref"),
      }),
    );
    expect(original).toEqual(before);
    expect(applyOperations(original, [create("Retry")]).result.outcomes[0].id).toBe("2");
  });

  it("suggests a ref when deleting a missing numeric ID", () => {
    expect(() => applyOperations(EMPTY_STATE, [{ action: "delete", id: "99" }])).toThrow(
      expect.objectContaining({
        code: "not_found",
        field: "id",
        id: "99",
        message: expect.stringContaining("give its create a ref"),
      }),
    );
  });

  it("resolves earlier refs alongside existing IDs in creates and updates", () => {
    const original = makeState([makeTask("1")]);
    const { operations } = parseWrite({
      operations: [
        { ...create("A"), ref: "Build_A-1" },
        {
          action: "create",
          ref: "B",
          task: { subject: "B", description: "Details", dependsOn: ["1", "Build_A-1"] },
        },
        { action: "update", id: "1", set: { dependsOn: ["Build_A-1"] } },
      ],
    });
    const { state, result } = applyOperations(original, operations);
    expect(state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn }))).toEqual([
      { id: "1", dependsOn: ["2"] },
      { id: "2", dependsOn: [] },
      { id: "3", dependsOn: ["1", "2"] },
    ]);
    expect(result.outcomes.map(({ id }) => id)).toEqual(["2", "3", "1"]);
    for (const task of state.tasks) expect(task).not.toHaveProperty("ref");
  });

  it.each(["Later", "Unknown"])("rejects unresolved ref %s atomically", (ref) => {
    const original = makeState([makeTask()]);
    const before = structuredClone(original);
    expect(() =>
      applyOperations(original, [
        { ...create("Earlier"), ref: "Earlier" },
        { action: "update", id: "1", set: { dependsOn: [ref] } },
        { ...create("Later"), ref: "Later" },
      ]),
    ).toThrow(
      expect.objectContaining({ code: "not_found", field: "dependsOn", operationIndex: 1 }),
    );
    expect(original).toEqual(before);
    expect(applyOperations(original, [create("Retry")]).result.outcomes[0].id).toBe("2");
  });

  it("rejects duplicate refs atomically", () => {
    const before = structuredClone(EMPTY_STATE);
    expect(() =>
      applyOperations(EMPTY_STATE, [
        { ...create("A"), ref: "same" },
        { ...create("B"), ref: "same" },
      ]),
    ).toThrow(expect.objectContaining({ code: "invalid_input", field: "ref", operationIndex: 1 }));
    expect(EMPTY_STATE).toEqual(before);
  });

  it.each(["1", "99"])("requires numeric dependency %s to exist before the request", (id) => {
    expect(() =>
      applyOperations(EMPTY_STATE, [
        { ...create("A"), ref: "A" },
        { action: "create", task: { subject: "B", description: "Details", dependsOn: [id] } },
      ]),
    ).toThrow(
      expect.objectContaining({
        code: "not_found",
        field: "dependsOn",
        operationIndex: 1,
        id,
        message: expect.stringContaining("give its create a ref"),
      }),
    );
  });

  it("accepts a ref-only chain and rejects self and forward edges before they can form a cycle", () => {
    const a = { ...create("A"), ref: "A" };
    const b = {
      action: "create" as const,
      ref: "B",
      task: { subject: "B", description: "Details", dependsOn: ["A"] },
    };
    const chain = applyOperations(EMPTY_STATE, [
      a,
      b,
      {
        action: "create",
        ref: "C",
        task: { subject: "C", description: "Details", dependsOn: ["B"] },
      },
    ]).state;
    expect(chain.tasks.map(({ dependsOn }) => dependsOn)).toEqual([[], ["1"], ["2"]]);
    for (const ref of ["A", "B"]) {
      expect(() =>
        applyOperations(EMPTY_STATE, [{ ...a, task: { ...a.task, dependsOn: [ref] } }, b]),
      ).toThrow(
        expect.objectContaining({ code: "not_found", field: "dependsOn", operationIndex: 0 }),
      );
    }
  });

  it("does not carry refs into later requests", () => {
    const { state } = applyOperations(EMPTY_STATE, [{ ...create("A"), ref: "A" }]);
    expect(() =>
      applyOperations(state, [{ action: "update", id: "1", set: { dependsOn: ["A"] } }]),
    ).toThrow(
      expect.objectContaining({ code: "not_found", field: "dependsOn", operationIndex: 0 }),
    );
  });
});
