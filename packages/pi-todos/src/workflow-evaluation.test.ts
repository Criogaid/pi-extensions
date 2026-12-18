import "./setup.testing.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import { buildTaskContext } from "./pi/context.ts";
import { LIMITS } from "./pi/schema.ts";
import { getTaskState } from "./pi/store.ts";
import { registerTaskTools } from "./pi/tools/tasks.ts";
import { createMockCtx, createMockPi } from "./fixtures.testing.ts";

it("executes a planning and handoff scenario with bounded recurring context", async () => {
  const { pi, captured } = createMockPi();
  registerTaskTools(pi);
  const tool = captured.tools.get("TaskWrite");
  if (!tool?.prepareArguments) throw new Error("TaskWrite is missing");
  const ctx = createMockCtx();
  const operations = ["Reproduce", "Implement", "Verify", "Document", "Review"].map(
    (subject, index) => ({
      action: "create",
      task: {
        subject,
        description: `${subject} the parser fix and preserve supported inputs`,
        status: index === 0 ? "in_progress" : "pending",
      },
    }),
  );
  await tool.execute("plan", tool.prepareArguments({ operations }), undefined, undefined, ctx);
  const before = buildTaskContext(getTaskState("test-session"));
  const result = await tool.execute(
    "handoff",
    tool.prepareArguments({
      operations: [
        {
          action: "update",
          id: "1",
          set: { status: "completed", progress: "Failing input captured" },
        },
        {
          action: "update",
          id: "2",
          set: {
            status: "in_progress",
            progress: "Patch the parser, then run regression tests",
            dependsOn: ["1"],
          },
        },
      ],
    }),
    undefined,
    undefined,
    ctx,
  );
  const after = buildTaskContext(getTaskState("test-session"));
  assert.equal(pi.appendEntry.mock.callCount(), 2);
  assert.equal(result.isError, false);
  assert.ok(after);
  assert.ok(after.includes("Patch the parser"));
  const handoffContextBytes = Buffer.byteLength(after);
  assert.ok(handoffContextBytes <= LIMITS.contextBytes);
  if (process.env.PI_TODOS_REPORT_COST === "1") {
    const declarations = [...captured.tools.values()].map(
      ({ name, description, promptSnippet, promptGuidelines, parameters }) => ({
        name,
        description,
        promptSnippet,
        promptGuidelines,
        parameters,
      }),
    );
    console.info(
      JSON.stringify({
        unit: "UTF-8 bytes, not tokens or billed requests",
        toolDeclarationBytes: Buffer.byteLength(JSON.stringify(declarations)),
        initialContextBytes: Buffer.byteLength(before ?? ""),
        handoffContextBytes,
        hundredUnchangedRequestsContextBytes: handoffContextBytes * 100,
        scriptedOperations: operations.length + 2,
        scriptedToolCalls: 2,
        snapshots: 2,
      }),
    );
  }
});
