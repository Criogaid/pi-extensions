import "../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeSnapshotEntry, makeState, makeTask } from "../fixtures.testing.ts";
import { buildTaskContext, carriedOverTasks, taskContextIndex } from "./context.ts";
import { LIMITS } from "./schema.ts";

describe("bounded current-state context", () => {
  it("shortens CJK text when equal-length ASCII fields fit the context byte budget", () => {
    const context = (char: string) => {
      const text = buildTaskContext(
        makeState(
          ["1", "2", "3"].map((id) =>
            makeTask(id, {
              status: "in_progress",
              description: char.repeat(LIMITS.contextFieldChars),
            }),
          ),
        ),
      );
      assert.ok(text);
      assert.ok(Buffer.byteLength(text) <= LIMITS.contextBytes);
      return text
        .split("\n")
        .slice(1, -1)
        .map((row) => JSON.parse(row).truncatedFields);
    };
    assert.deepEqual(context("x"), [[], [], []]);
    assert.deepEqual(context("界"), [[], [], ["description"]]);
  });
  it("includes owners only when assigned and reports only shortened fields in JSON rows", () => {
    const state = makeState([
      makeTask("1", {
        status: "in_progress",
        owner: "agent",
        description: "Requirements",
        progress: "Started",
      }),
      makeTask("2", { description: "Omitted requirements" }),
      makeTask("3", {
        status: "in_progress",
        description: "😀".repeat(LIMITS.contextFieldChars + 1),
      }),
      makeTask("4", { status: "in_progress", progress: "😀".repeat(LIMITS.contextFieldChars + 1) }),
    ]);
    const text = buildTaskContext(state);
    assert.ok(text);

    const rows: Record<string, unknown>[] = text
      .split("\n")
      .slice(1, -1)
      .map((row) => JSON.parse(row));
    assert.equal(rows.length, 4);
    const owned = rows.find((row) => row.id === "1");
    assert.deepEqual(owned?.truncatedFields, []);
    assert.partialDeepStrictEqual(owned, {
      owner: "agent",
      description: "Requirements",
      progress: "Started",
    });
    const pending = rows.find((row) => row.id === "2");
    assert.ok(pending);
    assert.ok(!Object.hasOwn(pending, "owner"));
    assert.ok(!Object.hasOwn(pending, "description"));
    assert.ok(Object.hasOwn(pending, "truncatedFields"));
    assert.deepEqual(pending.truncatedFields, []);
    const descriptionRow = rows.find((row) => row.id === "3");
    assert.equal(descriptionRow?.description, "😀".repeat(LIMITS.contextFieldChars));
    assert.deepEqual(descriptionRow?.truncatedFields, ["description"]);
    const progressRow = rows.find((row) => row.id === "4");
    assert.equal(progressRow?.progress, "😀".repeat(LIMITS.contextFieldChars / 2));
    assert.deepEqual(progressRow?.truncatedFields, ["progress"]);
  });
  it("includes active requirements and progress, prioritizes work in progress, and excludes metadata", () => {
    const state = makeState([
      makeTask("1"),
      makeTask("2", {
        status: "in_progress",
        description: "Must preserve data",
        progress: "Next check",
        dependsOn: ["1"],
        metadata: { secret: "not-context" },
      }),
      makeTask("3", { status: "completed" }),
    ]);
    const text = buildTaskContext(state);
    assert.ok(text);
    assert.ok(text.includes("Must preserve data"));
    assert.ok(text.includes("Next check"));
    assert.ok(!text.includes("not-context"));
    assert.ok(!text.includes("Task 3"));
    assert.ok(text.indexOf('"id":"2"') < text.indexOf('"id":"1"'));
  });
  it("omits empty and completed-only state but never hides tasks through metadata", () => {
    assert.equal(buildTaskContext(makeState()), undefined);
    assert.equal(buildTaskContext(makeState([makeTask("1", { status: "completed" })])), undefined);
    assert.ok(
      buildTaskContext(makeState([makeTask("1", { metadata: { _internal: true } })]))?.includes(
        "Task 1",
      ),
    );
  });
  it("reports shortened fields and omitted tasks while bounding escaped output", () => {
    const state = makeState(
      Array.from({ length: 30 }, (_, i) =>
        makeTask(String(i + 1), {
          status: "in_progress",
          description: "😀\u2028\u009b".repeat(1000),
          progress: "p".repeat(LIMITS.progressChars),
        }),
      ),
    );
    const text = buildTaskContext(state);
    assert.ok(text);
    assert.ok(Buffer.byteLength(text) <= LIMITS.contextBytes);
    assert.ok(text.includes("omitted"));
    assert.ok(text.includes("TaskRead"));
    assert.doesNotMatch(text, /[\u009b\u2028]/u);
    const rows = text?.split("\n").filter((row) => row.startsWith("{")) ?? [];
    assert.ok(rows.length > 0);
    for (const row of rows)
      assert.deepEqual(JSON.parse(row).truncatedFields, ["description", "progress"]);
  });
});

describe("carried-over snapshot selection", () => {
  it("returns no state for an empty branch or unrelated entries", () => {
    assert.equal(carriedOverTasks([], new Set()), undefined);
    assert.equal(
      carriedOverTasks(
        [null, { type: "message" }, { type: "custom", customType: "other" }],
        new Set(),
      ),
      undefined,
    );
  });
  it("returns no state when the first snapshot is visible", () => {
    assert.equal(
      carriedOverTasks([makeSnapshotEntry(makeState(), "visible")], new Set(["visible"])),
      undefined,
    );
  });
  for (const toolCallId of ["visible/1", "visible/257", "visible/1/2", "visible/1/2/3"]) {
    it(`treats snapshot ${toolCallId} as part of its visible outer call`, () => {
      const entry = makeSnapshotEntry(makeState([makeTask("1")]), toolCallId);
      assert.equal(carriedOverTasks([entry], new Set(["visible"])), undefined);
    });
  }
  it("matches a full outer id containing slashes", () => {
    const entry = makeSnapshotEntry(makeState([makeTask("1")]), "provider/call/1/2");
    assert.equal(carriedOverTasks([entry], new Set(["provider/call/1"])), undefined);
  });
  for (const toolCallId of ["visible-other/1", "visible2/1", "visible/child", "visible/1-extra"]) {
    it(`does not match unrelated snapshot ${toolCallId} to a visible call`, () => {
      const state = makeState([makeTask("1")]);
      assert.deepEqual(
        carriedOverTasks([makeSnapshotEntry(state, toolCallId)], new Set(["visible"]))?.state,
        state,
      );
    });
  }
  it("keeps only the hidden baseline before a visible wrapper and restores nested writes once it is hidden", () => {
    const baseline = makeState([makeTask("1", { progress: "Before compaction" })]);
    const updated = makeState([makeTask("1", { progress: "Inside wrapper" })]);
    const entries = [
      makeSnapshotEntry(baseline, "old/1"),
      makeSnapshotEntry(updated, "visible/1/2"),
    ];
    assert.deepEqual(carriedOverTasks(entries, new Set(["visible"]))?.state, baseline);
    assert.deepEqual(carriedOverTasks(entries, new Set())?.state, updated);
  });
  it("selects the last hidden snapshot and stops decoding at the first visible snapshot", () => {
    const state = makeState([makeTask("2")]);
    const hidden = { ...makeSnapshotEntry(state, "hidden"), timestamp: "2026-02-03T04:05:06.000Z" };
    const visible = {
      ...makeSnapshotEntry(makeState(), "visible"),
      data: { toolCallId: "visible" },
    };
    function* branch() {
      yield makeSnapshotEntry(makeState());
      yield hidden;
      yield visible;
      yield { ...hidden, data: null };
    }
    assert.deepEqual(carriedOverTasks(branch(), new Set(["visible"])), {
      state,
      timestamp: Date.parse(hidden.timestamp),
    });
  });
  it("treats snapshots without a tool call id as hidden", () => {
    const state = makeState([makeTask("1")]);
    const entry = makeSnapshotEntry(state);
    assert.deepEqual(carriedOverTasks([entry], new Set(["visible"])), {
      state,
      timestamp: Date.parse(entry.timestamp),
    });
  });
  for (const timestamp of ["invalid", undefined, 123]) {
    it(`uses zero for an invalid timestamp: ${timestamp}`, () => {
      const state = makeState([makeTask("1")]);
      assert.deepEqual(carriedOverTasks([{ ...makeSnapshotEntry(state), timestamp }], new Set()), {
        state,
        timestamp: 0,
      });
    });
  }
  it("propagates a malformed selected snapshot", () => {
    const entry = { ...makeSnapshotEntry(makeState()), data: { version: 1 } };
    assert.throws(() => carriedOverTasks([entry], new Set()));
  });
});

describe("task context insertion index", () => {
  it("starts at zero without a compaction summary", () => {
    assert.equal(taskContextIndex([]), 0);
    assert.equal(taskContextIndex([{ role: "user" }, { role: "toolResult" }]), 0);
  });
  it("inserts immediately after the last compaction summary", () => {
    assert.equal(
      taskContextIndex([
        { role: "compactionSummary" },
        { role: "user" },
        { role: "compactionSummary" },
        { role: "assistant" },
      ]),
      3,
    );
  });
});
