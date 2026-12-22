import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeState, makeTask } from "../fixtures.testing.ts";
import {
  activeTasks,
  applyOperations,
  EMPTY_STATE,
  isUnfinished,
  openBlockers,
  panelTasks,
  readTasks,
  summarizeTasks,
  validateGraph,
} from "./model.ts";
import { LIMITS, parseWrite, TASK_STATUSES, TaskError, type TaskOperation } from "./schema.ts";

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
    assert.deepEqual(original, before);
    assert.deepEqual(
      result.state.tasks.map((task) => task.status),
      ["completed", "in_progress", "pending"],
    );
    assert.equal(result.result.nextReady?.id, "3");
    assert.deepEqual(
      result.result.active.tasks.map((task) => task.id),
      ["2", "3"],
    );
    assert.equal(result.state.tasks[0].description, original.tasks[0].description);
  });
  it("rolls back earlier operations and allocated IDs on a middle failure", () => {
    const state = makeState([makeTask()]);
    assert.throws(
      () =>
        applyOperations(state, [
          create("New"),
          { action: "update", id: "99", set: {} },
          create("Later"),
        ]),
      TaskError,
    );
    assert.equal(state.tasks.length, 1);
    assert.equal(applyOperations(state, [create("Retry")]).result.outcomes[0].id, "2");
  });
  it("rejects references to IDs allocated in the same request and updates after deletion", () => {
    assert.throws(
      () => applyOperations(EMPTY_STATE, [create("First"), { action: "update", id: "1", set: {} }]),
      TaskError,
    );
    assert.throws(
      () =>
        applyOperations(EMPTY_STATE, [
          create("First"),
          { action: "create", task: { subject: "Next", description: "Details", dependsOn: ["1"] } },
        ]),
      TaskError,
    );
    assert.throws(
      () =>
        applyOperations(makeState([makeTask()]), [
          { action: "delete", id: "1" },
          { action: "update", id: "1", set: {} },
        ]),
      TaskError,
    );
  });
  it("replaces dependencies, accepts final graph repairs, and rejects unresolved cycles", () => {
    const state = makeState([makeTask("1", { dependsOn: ["2"] }), makeTask("2"), makeTask("3")]);
    const ops = [{ action: "update" as const, id: "2", set: { dependsOn: ["1"] } }];
    assert.throws(() => applyOperations(state, ops), TaskError);
    const final = applyOperations(state, [
      ...ops,
      { action: "update", id: "1", set: { dependsOn: ["3"] } },
    ]).state;
    assert.deepEqual(
      final.tasks.map((task) => task.dependsOn),
      [["3"], ["1"], []],
    );
    for (const dependsOn of [["1"], ["99"]])
      assert.throws(
        () => applyOperations(state, [{ action: "update", id: "1", set: { dependsOn } }]),
        TaskError,
      );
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
    assert.partialDeepStrictEqual(changed.tasks[0], {
      metadata: { value: null, _internal: true },
      progress: "New",
      description: "Details 1",
    });
    assert.ok(!Object.hasOwn(changed.tasks[0], "owner"));
    assert.equal(activeTasks(changed).length, 1);
    assert.ok(
      !Object.hasOwn(
        applyOperations(changed, [{ action: "update", id: "1", set: { metadata: null } }]).state
          .tasks[0],
        "metadata",
      ),
    );
  });
  it("recognizes net no-ops including reordered metadata keys", () => {
    const state = makeState([makeTask("1", { metadata: { a: 1, b: 2 } })]);
    const result = applyOperations(state, [
      { action: "update", id: "1", set: { status: "completed" } },
      { action: "update", id: "1", set: { status: "pending", metadata: { b: 2, a: 1 } } },
    ]);
    assert.equal(result.state, state);
    assert.equal(result.result.changed, false);
  });
  it("deletes references without reusing IDs and rejects exhausted IDs", () => {
    const state = makeState([makeTask("1"), makeTask("2", { dependsOn: ["1"] })]);
    const final = applyOperations(state, [{ action: "delete", id: "1" }]).state;
    assert.deepEqual(final.tasks[0].dependsOn, []);
    assert.equal(applyOperations(final, [create("New")]).result.outcomes[0].id, "3");
    assert.throws(
      () => applyOperations(makeState([], Number.MAX_SAFE_INTEGER), [create("Overflow")]),
      TaskError,
    );
  });
  it("reports released dependents in task order when deleting by ID", () => {
    const original = makeState([
      makeTask("1"),
      makeTask("3", { dependsOn: ["1", "4"] }),
      makeTask("2", { dependsOn: ["1"] }),
      makeTask("4"),
    ]);
    const { state, result } = applyOperations(original, [{ action: "delete", id: "1" }]);
    assert.deepEqual(result.outcomes, [
      { action: "delete", id: "1", changed: true, released: ["3", "2"] },
    ]);
    assert.deepEqual(
      state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn })),
      [
        { id: "3", dependsOn: ["4"] },
        { id: "2", dependsOn: [] },
        { id: "4", dependsOn: [] },
      ],
    );
  });
  it("omits released when deleting a task with no dependents", () => {
    const { result } = applyOperations(makeState([makeTask()]), [{ action: "delete", id: "1" }]);
    assert.deepEqual(result.outcomes, [{ action: "delete", id: "1", changed: true }]);
    assert.ok(!Object.hasOwn(result.outcomes[0], "released"));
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
    assert.deepEqual(result.outcomes, [
      { action: "delete", id: "1", changed: true, released: ["3"] },
      { action: "delete", id: "2", changed: true },
    ]);
    assert.deepEqual(
      state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn })),
      [{ id: "3", dependsOn: [] }],
    );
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
    assert.deepEqual(result.outcomes, [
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
    assert.deepEqual(first.result.outcomes, [
      { action: "delete", id: "1", changed: true, released: ["3"] },
    ]);
    assert.deepEqual(second.result.outcomes, [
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
    assert.equal(released.length, dependentCount);
    assert.deepEqual(new Set(released), new Set(dependents.map((task) => task.id)));
  });
  for (const { name, task, operation, id } of [
    {
      name: "creating skipped without a reason",
      task: makeTask(),
      operation: { action: "create", task: { ...create("Skipped").task, status: "skipped" } },
      id: "3",
    },
    {
      name: "creating with a reason and default status",
      task: makeTask(),
      operation: {
        action: "create",
        task: { ...create("Pending").task, skipReason: "Out of scope" },
      },
      id: "3",
    },
    {
      name: "skipping with only an earlier checkpoint",
      task: makeTask("1", { progress: "Working" }),
      operation: { action: "update", id: "1", set: { status: "skipped" } },
      id: "1",
    },
    {
      name: "skipping with a null reason",
      task: makeTask(),
      operation: { action: "update", id: "1", set: { status: "skipped", skipReason: null } },
      id: "1",
    },
    {
      name: "clearing the reason while skipped",
      task: makeTask("1", { status: "skipped", skipReason: "No longer needed" }),
      operation: { action: "update", id: "1", set: { skipReason: null } },
      id: "1",
    },
    {
      name: "reopening with a new reason",
      task: makeTask("1", { status: "skipped", skipReason: "No longer needed" }),
      operation: {
        action: "update",
        id: "1",
        set: { status: "pending", skipReason: "Still not needed" },
      },
      id: "1",
    },
  ] satisfies {
    name: string;
    task: ReturnType<typeof makeTask>;
    operation: TaskOperation;
    id: string;
  }[]) {
    it(`rejects ${name} and rolls back the batch`, () => {
      const state = makeState([task]);
      const before = structuredClone(state);
      assert.throws(
        () => applyOperations(state, [create("First"), operation, create("Later")]),
        (error: unknown) => {
          assert.ok(error instanceof TaskError);
          assert.equal(error.code, "INVALID_ARGUMENTS");
          assert.equal(error.field, "skipReason");
          assert.equal(error.index, 1);
          assert.equal(error.id, id);
          return true;
        },
      );
      assert.deepEqual(state, before);
      assert.equal(applyOperations(state, [create("Retry")]).result.outcomes[0].id, "2");
    });
  }
  it("keeps the reason when repeating skipped and lets progress and reason change independently", () => {
    const state = makeState([
      makeTask("1", { status: "skipped", skipReason: "No longer needed", progress: "Started" }),
    ]);
    const replaced = applyOperations(state, [
      { action: "update", id: "1", set: { skipReason: "Covered elsewhere" } },
    ]).state;
    assert.deepEqual(replaced.tasks, [
      makeTask("1", { status: "skipped", skipReason: "Covered elsewhere", progress: "Started" }),
    ]);

    const edited = applyOperations(replaced, [
      { action: "update", id: "1", set: { status: "skipped", progress: null } },
    ]).state;
    assert.deepEqual(edited.tasks, [
      makeTask("1", { status: "skipped", skipReason: "Covered elsewhere" }),
    ]);
  });
  it("accepts a null reason outside skipped on create and update", () => {
    const { state, result } = applyOperations(makeState(), [
      { action: "create", task: { ...create("Pending").task, skipReason: null } },
    ]);
    assert.ok(!Object.hasOwn(state.tasks[0], "skipReason"));
    assert.equal(result.changed, true);
    const cleared = applyOperations(state, [
      { action: "update", id: "1", set: { skipReason: null } },
    ]);
    assert.deepEqual(cleared.state, state);
    assert.equal(cleared.result.changed, false);
  });
  for (const { from, to } of TASK_STATUSES.flatMap((from) =>
    TASK_STATUSES.map((to) => ({ from, to })),
  )) {
    it(`allows ${from} to ${to}`, () => {
      const skipReason = from === "skipped" ? "Original reason" : undefined;
      const newReason = from !== "skipped" && to === "skipped" ? "New reason" : undefined;
      const state = makeState([
        makeTask("1", {
          status: from,
          progress: "Checkpoint",
          ...(skipReason !== undefined && { skipReason }),
        }),
        makeTask("2", { dependsOn: ["1"], status: "completed" }),
      ]);
      const final = applyOperations(state, [
        {
          action: "update",
          id: "1",
          set: { status: to, ...(newReason !== undefined && { skipReason: newReason }) },
        },
      ]).state;
      const unfinished = to === "pending" || to === "in_progress";
      assert.equal(final.tasks[0].status, to);
      assert.equal(final.tasks[0].progress, "Checkpoint");
      if (to === "skipped") assert.equal(final.tasks[0].skipReason, newReason ?? skipReason);
      else assert.ok(!Object.hasOwn(final.tasks[0], "skipReason"));
      assert.equal(isUnfinished(final.tasks[0]), unfinished);
      assert.equal(final.tasks[1].status, "completed");
      assert.deepEqual(openBlockers(final, final.tasks[1]), unfinished ? ["1"] : []);
    });
  }
  it("starts a blocked later task while earlier work remains pending and in progress", () => {
    const state = makeState([
      makeTask("1"),
      makeTask("2", { status: "in_progress" }),
      makeTask("3", { dependsOn: ["1"] }),
    ]);
    const { state: final, result } = applyOperations(state, [
      { action: "update", id: "3", set: { status: "in_progress" } },
    ]);
    assert.equal(result.changed, true);
    assert.deepEqual(
      final.tasks.map(({ status }) => status),
      ["pending", "in_progress", "in_progress"],
    );
    assert.equal(result.nextReady?.id, "1");
  });
});
describe("graph validation", () => {
  for (const id of ["99", "1"]) {
    it(`rejects prerequisite ${id} before cycle detection`, () => {
      const state = makeState([makeTask("1", { dependsOn: [id] })]);
      assert.throws(() => validateGraph(state), TaskError);
      assert.throws(() => validateGraph(state), {
        code: "INVALID_GRAPH",
        id: "1",
        field: "dependsOn",
        message:
          "dependsOn: prerequisites must exist and differ from the task. Task state unchanged.",
      });
    });
  }
  it("rejects a genuine cycle with the cycle diagnostic", () => {
    const state = makeState([
      makeTask("1", { dependsOn: ["2"] }),
      makeTask("2", { dependsOn: ["1"] }),
    ]);
    assert.throws(() => validateGraph(state), TaskError);
    assert.throws(() => validateGraph(state), {
      code: "INVALID_GRAPH",
      field: "dependsOn",
      message:
        "dependsOn: dependencies must not contain a cycle; tasks that cannot be ordered: 1, 2. Task state unchanged.",
    });
  });
  it("lists cycle dependents in task order and excludes unrelated acyclic tasks", () => {
    const state = makeState([
      makeTask("1", { dependsOn: ["2"] }),
      makeTask("2", { dependsOn: ["1"] }),
      makeTask("3", { dependsOn: ["1"] }),
      makeTask("4"),
    ]);
    assert.throws(() => validateGraph(state), TaskError);
    assert.throws(() => validateGraph(state), {
      code: "INVALID_GRAPH",
      field: "dependsOn",
      message:
        "dependsOn: dependencies must not contain a cycle; tasks that cannot be ordered: 1, 2, 3. Task state unchanged.",
    });
  });
  for (const count of [10, 11, 14]) {
    it(`bounds the diagnostic for a ${count}-task ring`, () => {
      const state = makeState(
        Array.from({ length: count }, (_, i) =>
          makeTask(String(i + 1), { dependsOn: [String(((i + 1) % count) + 1)] }),
        ),
      );
      assert.throws(() => validateGraph(state), TaskError);
      assert.throws(() => validateGraph(state), {
        code: "INVALID_GRAPH",
        field: "dependsOn",
        message:
          "dependsOn: dependencies must not contain a cycle; tasks that cannot be ordered: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10" +
          (count === 10 ? "" : count === 11 ? ", and 1 more" : ", and 4 more") +
          ". Task state unchanged.",
      });
    });
  }
});

describe("bounded shared views", () => {
  it("fits fewer CJK subjects than equal-length ASCII subjects in a summary", () => {
    const page = (char: string) =>
      summarizeTasks(
        makeState(
          Array.from({ length: LIMITS.summaryItems }, (_, i) =>
            makeTask(String(i + 1), { subject: char.repeat(LIMITS.subjectChars) }),
          ),
        ),
      );
    const ascii = page("x");
    const cjk = page("界");
    assert.equal(ascii.tasks.length, LIMITS.summaryItems);
    assert.ok(cjk.tasks.length > 0 && cjk.tasks.length < ascii.tasks.length);
    assert.equal(cjk.nextAfterId, cjk.tasks.at(-1)?.id);
    assert.ok(Buffer.byteLength(JSON.stringify(cjk)) <= LIMITS.summaryBytes);
  });
  it("paginates CJK descriptions before equal-length ASCII descriptions", () => {
    const ids = ["1", "2", "3"];
    const page = (char: string) =>
      readTasks(makeState(ids.map((id) => makeTask(id, { description: char.repeat(4000) }))), {
        view: "details",
        ids,
      });
    const ascii = page("x");
    const cjk = page("界");
    assert.equal(ascii.tasks.length, ids.length);
    assert.equal(cjk.view, "details");
    assert.equal(cjk.tasks.length, 1);
    assert.deepEqual(cjk.nextIds, ids.slice(1));
    assert.ok(Buffer.byteLength(JSON.stringify(cjk)) <= LIMITS.outputBytes);
  });
  it("returns an oversized CJK detail record in full on a single-task page", () => {
    const task = makeTask("1", { description: "界".repeat(LIMITS.descriptionChars) });
    const page = readTasks(makeState([task]), { view: "details", ids: [task.id] });
    assert.deepEqual(page, {
      view: "details",
      tasks: [{ ...task, blockedBy: [] }],
      nextIds: [],
    });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) > LIMITS.outputBytes);
  });
  it("advances past oversized CJK detail records until no tasks remain", () => {
    const a = makeTask("1", { description: "界".repeat(LIMITS.descriptionChars) });
    const b = makeTask("2", { description: "文".repeat(LIMITS.descriptionChars) });
    const state = makeState([a, b]);
    const first = readTasks(state, { view: "details", ids: [a.id, b.id] });
    assert.equal(first.view, "details");
    assert.deepEqual(first.tasks, [{ ...a, blockedBy: [] }]);
    assert.deepEqual(first.nextIds, [b.id]);
    const second = readTasks(state, { view: "details", ids: first.nextIds });
    assert.deepEqual(second, {
      view: "details",
      tasks: [{ ...b, blockedBy: [] }],
      nextIds: [],
    });
  });
  it("packs small ASCII detail records into one page within the output budget", () => {
    const tasks = Array.from({ length: LIMITS.selectedIds }, (_, i) => makeTask(String(i + 1)));
    const page = readTasks(makeState(tasks), {
      view: "details",
      ids: tasks.map((task) => task.id),
    });
    assert.deepEqual(page, {
      view: "details",
      tasks: tasks.map((task) => ({ ...task, blockedBy: [] })),
      nextIds: [],
    });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= LIMITS.outputBytes);
  });
  for (const scope of ["active", "all"] as const) {
    it(`includes a continuation only when ${scope} tasks remain`, () => {
      for (const count of [0, 1, LIMITS.summaryItems, LIMITS.summaryItems + 1]) {
        const state = makeState(Array.from({ length: count }, (_, i) => makeTask(String(i + 1))));
        const page = summarizeTasks(state, { scope });
        assert.equal(page.tasks.length, Math.min(count, LIMITS.summaryItems));
        if (count > LIMITS.summaryItems) {
          assert.ok(Object.hasOwn(page, "nextAfterId"));
          assert.deepEqual(page.nextAfterId, String(LIMITS.summaryItems));
          const last = summarizeTasks(state, { scope, afterId: page.nextAfterId });
          assert.deepEqual(
            last.tasks.map((task) => task.id),
            [String(count)],
          );
          assert.partialDeepStrictEqual(last, { total: count, omitted: 0 });
          assert.ok(!Object.hasOwn(last, "nextAfterId"));
        } else {
          assert.ok(!Object.hasOwn(page, "nextAfterId"));
        }
      }
    });
  }
  it("includes a summary that exactly fills the serialized character budget", () => {
    const tasks = Array.from({ length: 5 }, (_, i) =>
      makeTask(String(i + 1), { subject: `x${"\0".repeat(LIMITS.subjectChars - 1)}` }),
    );
    const last = makeTask("6", { subject: "x" });
    const unpadded = readTasks(makeState([...tasks, last]), {});
    const padding = LIMITS.summaryBytes - Buffer.byteLength(JSON.stringify(unpadded));
    const escapedNulLength = JSON.stringify("\0").length - 2;
    const subject =
      "x".repeat(1 + (padding % escapedNulLength)) +
      "\0".repeat(Math.floor(padding / escapedNulLength));
    const page = readTasks(makeState([...tasks, { ...last, subject }]), {});
    assert.deepEqual(
      page.tasks.map((task) => task.id),
      [...tasks, last].map((task) => task.id),
    );
    assert.equal(Buffer.byteLength(JSON.stringify(page)), LIMITS.summaryBytes);
  });
  it("preserves owner presence in read and write summaries", () => {
    const state = makeState([makeTask("1", { owner: "agent" }), makeTask("2")]);
    const page = summarizeTasks(state);
    assert.ok(Object.hasOwn(page.tasks[0], "owner"));
    assert.deepEqual(page.tasks[0].owner, "agent");
    assert.ok(!Object.hasOwn(page.tasks[1], "owner"));
    const { result } = applyOperations(state, [
      { action: "update", id: "1", set: { progress: "Started" } },
    ]);
    assert.ok(Object.hasOwn(result.active.tasks[0], "owner"));
    assert.deepEqual(result.active.tasks[0].owner, "agent");
    assert.ok(!Object.hasOwn(result.active.tasks[1], "owner"));
    assert.ok(result.nextReady);
    assert.partialDeepStrictEqual(result.nextReady, { id: "2" });
    assert.ok(!Object.hasOwn(result.nextReady, "owner"));
  });
  it("hides completed-only panels but retains readable and reopenable tasks", () => {
    const state = makeState([makeTask("1", { status: "completed" })]);
    assert.deepEqual(panelTasks(state), []);
    assert.deepEqual(readTasks(state, {}).tasks, []);
    assert.equal(readTasks(state, { scope: "all" }).tasks.length, 1);
    assert.equal(
      panelTasks(
        applyOperations(state, [{ action: "update", id: "1", set: { status: "in_progress" } }])
          .state,
      ).length,
      1,
    );
  });
  it("paginates by numeric creation ID without losing or duplicating tasks", () => {
    const state = makeState(
      Array.from({ length: LIMITS.summaryItems + 3 }, (_, i) => makeTask(String(i + 1))),
    );
    const first = readTasks(state, {});
    if (first.view !== "summary") throw new Error("expected summary");
    const second = readTasks(state, { afterId: first.nextAfterId });
    assert.deepEqual(
      [...first.tasks, ...second.tasks].map((task) => task.id),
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
      assert.ok(page.tasks.length > 0);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= LIMITS.outputBytes);
      found.push(...page.tasks);
      ids = page.nextIds;
    }
    assert.deepEqual(
      found.map(({ blockedBy: _blockedBy, ...task }) => task),
      requested,
    );
    assert.throws(() => readTasks(state, { view: "details", ids: ["99"] }), TaskError);
  });
  it("rejects a task whose encoded contents exceed the record budget", () => {
    const input = parseWrite({
      operations: [
        { action: "create", task: { subject: "Big", description: "\u0000x".repeat(3000) } },
      ],
    });
    assert.throws(() => applyOperations(EMPTY_STATE, input.operations), TaskError);
  });
});

it("does not expose mutable state through detail results", () => {
  const state = makeState([makeTask("1", { metadata: { value: true } })]);
  const page = readTasks(state, { view: "details", ids: ["1"] });
  if (page.view !== "details") throw new Error("expected details");
  page.tasks[0].dependsOn.push("99");
  if (page.tasks[0].metadata) page.tasks[0].metadata.value = false;
  assert.partialDeepStrictEqual(state.tasks[0], { dependsOn: [], metadata: { value: true } });
});

describe("batch-local task refs", () => {
  it("updates a task created earlier by ref and echoes refs only for creates", () => {
    const { state, result } = applyOperations(EMPTY_STATE, [
      { ...create("Build"), ref: "Build" },
      { action: "update", id: "Build", set: { status: "in_progress", progress: "Started" } },
      create("Follow-up"),
    ]);
    assert.partialDeepStrictEqual(state.tasks[0], {
      id: "1",
      status: "in_progress",
      progress: "Started",
    });
    assert.deepEqual(result.outcomes, [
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
    assert.deepEqual(
      state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn })),
      [
        { id: "1", dependsOn: [] },
        { id: "3", dependsOn: [] },
      ],
    );
    assert.deepEqual(result.outcomes, [
      { action: "create", id: "2", changed: true, ref: "Build" },
      { action: "update", id: "1", changed: true },
      { action: "create", id: "3", changed: true },
      { action: "delete", id: "2", changed: true, released: ["1", "3"] },
    ]);
    assert.deepEqual(original, before);
  });

  for (const operation of [
    { action: "update", id: "Later", set: {} },
    { action: "delete", id: "Later" },
    { action: "update", id: "Unknown", set: {} },
    { action: "delete", id: "Unknown" },
  ] as const) {
    it(`rejects unresolved ${operation.action} target ${operation.id} atomically`, () => {
      const original = makeState([makeTask()]);
      const before = structuredClone(original);
      try {
        applyOperations(original, [
          { action: "update", id: "1", set: { progress: "Changed" } },
          { ...create("Earlier"), ref: "Earlier" },
          operation,
          { ...create("Later"), ref: "Later" },
        ]);
        assert.fail("expected unresolved target rejection");
      } catch (error) {
        assert.ok(error instanceof TaskError);
        assert.partialDeepStrictEqual(
          { ...error },
          {
            code: "NOT_FOUND",
            field: "id",
            index: 2,
          },
        );
        assert.ok(error.message.includes("must be created earlier"));
        assert.ok(Object.hasOwn(error, "id"));
        assert.deepEqual(error.id, undefined);
        assert.ok(!error.message.includes("give its create a ref"));
        assert.ok(!Object.hasOwn(JSON.parse(JSON.stringify(error)), "id"));
      }
      assert.deepEqual(original, before);
      assert.equal(applyOperations(original, [create("Retry")]).result.outcomes[0].id, "2");
    });
  }

  for (const { operation, field } of [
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
  ] satisfies { operation: TaskOperation; field: string }[]) {
    it(`rejects ${operation.action} ${field} referencing a ref deleted earlier in the batch atomically`, () => {
      const original = makeState([makeTask()]);
      const before = structuredClone(original);
      try {
        applyOperations(original, [
          { ...create("Build"), ref: "a" },
          { action: "delete", id: "a" },
          operation,
          { action: "update", id: "1", set: { dependsOn: [] } },
        ]);
        assert.fail("expected deleted ref rejection");
      } catch (error) {
        assert.ok(error instanceof TaskError);
        assert.partialDeepStrictEqual(
          { ...error },
          {
            code: "NOT_FOUND",
            field,
            index: 2,
          },
        );
        assert.ok(error.message.includes('ref "a" names a task already deleted in this request'));
        assert.ok(Object.hasOwn(error, "id"));
        assert.deepEqual(error.id, undefined);
        assert.ok(!Object.hasOwn(JSON.parse(JSON.stringify(error)), "id"));
      }
      assert.deepEqual(original, before);
    });
  }

  for (const { operation, field } of [
    { operation: { action: "update", id: "1", set: {} }, field: "id" },
    {
      operation: {
        action: "create",
        task: { subject: "Next", description: "Details", dependsOn: ["1"] },
      },
      field: "dependsOn",
    },
  ] satisfies { operation: TaskOperation; field: string }[]) {
    it(`preserves the numeric error and ref hint when ${field} references an ID deleted earlier in the batch`, () => {
      assert.throws(
        () => applyOperations(makeState([makeTask()]), [{ action: "delete", id: "1" }, operation]),
        {
          code: "NOT_FOUND",
          field,
          index: 1,
          id: "1",
          message:
            /ID must exist before this request and not have been deleted; to target a task created in this request, give its create a ref and use that/,
        },
      );
    });
  }

  it("rejects a guessed numeric update target even when its task has a ref", () => {
    const original = makeState([makeTask()]);
    const before = structuredClone(original);
    assert.throws(
      () =>
        applyOperations(original, [
          { ...create("Build"), ref: "Build" },
          { action: "update", id: "2", set: { status: "completed" } },
        ]),
      {
        code: "NOT_FOUND",
        field: "id",
        index: 1,
        id: "2",
        message: /give its create a ref/,
      },
    );
    assert.deepEqual(original, before);
    assert.equal(applyOperations(original, [create("Retry")]).result.outcomes[0].id, "2");
  });

  it("suggests a ref when deleting a missing numeric ID", () => {
    assert.throws(() => applyOperations(EMPTY_STATE, [{ action: "delete", id: "99" }]), {
      code: "NOT_FOUND",
      field: "id",
      id: "99",
      message: /give its create a ref/,
    });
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
    assert.deepEqual(
      state.tasks.map(({ id, dependsOn }) => ({ id, dependsOn })),
      [
        { id: "1", dependsOn: ["2"] },
        { id: "2", dependsOn: [] },
        { id: "3", dependsOn: ["1", "2"] },
      ],
    );
    assert.deepEqual(
      result.outcomes.map(({ id }) => id),
      ["2", "3", "1"],
    );
    for (const task of state.tasks) assert.ok(!Object.hasOwn(task, "ref"));
  });

  for (const ref of ["Later", "Unknown"]) {
    it(`rejects unresolved ref ${ref} atomically`, () => {
      const original = makeState([makeTask()]);
      const before = structuredClone(original);
      assert.throws(
        () =>
          applyOperations(original, [
            { ...create("Earlier"), ref: "Earlier" },
            { action: "update", id: "1", set: { dependsOn: [ref] } },
            { ...create("Later"), ref: "Later" },
          ]),
        { code: "NOT_FOUND", field: "dependsOn", index: 1 },
      );
      assert.deepEqual(original, before);
      assert.equal(applyOperations(original, [create("Retry")]).result.outcomes[0].id, "2");
    });
  }

  it("rejects duplicate refs atomically", () => {
    const before = structuredClone(EMPTY_STATE);
    assert.throws(
      () =>
        applyOperations(EMPTY_STATE, [
          { ...create("A"), ref: "same" },
          { ...create("B"), ref: "same" },
        ]),
      { code: "INVALID_ARGUMENTS", field: "ref", index: 1 },
    );
    assert.deepEqual(EMPTY_STATE, before);
  });

  for (const id of ["1", "99"]) {
    it(`requires numeric dependency ${id} to exist before the request`, () => {
      assert.throws(
        () =>
          applyOperations(EMPTY_STATE, [
            { ...create("A"), ref: "A" },
            { action: "create", task: { subject: "B", description: "Details", dependsOn: [id] } },
          ]),
        {
          code: "NOT_FOUND",
          field: "dependsOn",
          index: 1,
          id,
          message: /give its create a ref/,
        },
      );
    });
  }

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
    assert.deepEqual(
      chain.tasks.map(({ dependsOn }) => dependsOn),
      [[], ["1"], ["2"]],
    );
    for (const ref of ["A", "B"]) {
      assert.throws(
        () => applyOperations(EMPTY_STATE, [{ ...a, task: { ...a.task, dependsOn: [ref] } }, b]),
        { code: "NOT_FOUND", field: "dependsOn", index: 0 },
      );
    }
  });

  it("does not carry refs into later requests", () => {
    const { state } = applyOperations(EMPTY_STATE, [{ ...create("A"), ref: "A" }]);
    assert.throws(
      () => applyOperations(state, [{ action: "update", id: "1", set: { dependsOn: ["A"] } }]),
      { code: "NOT_FOUND", field: "dependsOn", index: 0 },
    );
  });
});
