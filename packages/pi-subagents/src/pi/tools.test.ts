import { waitFor } from "../setup.testing.ts";
import assert from "node:assert/strict";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { Delivery } from "./delivery.ts";
import { isMcpTool } from "./mcp.ts";
import type { SubagentRegistry as Registry } from "./runner.ts";
const { SubagentRegistry } = await import("./runner.ts");
import { host, parentContext, spec, usage } from "../fixtures.testing.ts";
import { sessions } from "../sdk-mock.testing.ts";

describe("isMcpTool", () => {
  for (const name of [
    "mcp__a__ping",
    "mcp__",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
  ]) {
    it(`recognizes ${name}`, () => assert.equal(isMcpTool(name), true));
  }
  for (const name of ["read", "mcp_a", "prefix_mcp__a", "list_mcp_resources_extra"]) {
    it(`rejects ${name}`, () => assert.equal(isMcpTool(name), false));
  }
});

function parentTool(name: string): ExtensionToolContext["tools"][number] {
  return {
    name,
    label: `Label ${name}`,
    description: `Description ${name}`,
    parameters: Type.Object({ value: Type.String() }),
    outputSchema: Type.Object({ value: Type.Number() }),
    execute: mock.fn(async () => ({ content: [], details: {} })),
  };
}

describe("ParentTools through the session extension", () => {
  let registry: Registry;
  let delivery: Delivery;
  beforeEach(() => {
    delivery = new Delivery(mock.fn());
    registry = new SubagentRegistry(mock.fn(), mock.fn(), delivery);
  });
  afterEach(async () => {
    await registry.replaceBranch();
  });

  const names = [
    "read",
    "subagent",
    "subagent_control",
    "mcp__a__ping",
    "mcp__a__write",
    "mcp__b__ping",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
  ];

  for (const row of [
    { tools: [], expected: [] },
    { tools: ["mcp__a__ping"], expected: ["mcp__a__ping"] },
    { tools: ["mcp__a__*"], expected: ["mcp__a__ping", "mcp__a__write"] },
    { tools: ["mcp__a__*", "mcp__a__ping"], expected: ["mcp__a__ping", "mcp__a__write"] },
    {
      tools: ["*"],
      expected: [
        "mcp__a__ping",
        "mcp__a__write",
        "mcp__b__ping",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
      ],
    },
  ]) {
    it(`registers only allowed MCP tools for ${JSON.stringify(row.tools)}`, async () => {
      const { tools, expected } = row;
      const parent = parentContext({ tools: names.map(parentTool) });
      const active = registry.start(host({ parent }), registry.create(spec({ tools })), "task");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      assert.deepEqual([...sessions[0].tools.keys()], expected);
      for (const name of expected) {
        const original = parent.tools.find((tool) => tool.name === name);
        const registered = sessions[0].tools.get(name);
        assert.ok(registered);
        assert.partialDeepStrictEqual(registered, {
          name,
          label: original?.label,
          description: original?.description,
        });
        assert.equal(registered?.parameters, original?.parameters);
        assert.equal(registered?.outputSchema, original?.outputSchema);
        assert.ok(!("exposure" in registered));
      }
      sessions[0].finish();
      await delivery.awaitRuns([active]);
    });
  }

  it("treats glob punctuation literally and matches whole tool names", async () => {
    const parent = parentContext({
      tools: ["mcp__a__a.b", "mcp__a__axb", "mcp__a__a.b_extra", "mcp__a__xa.b"].map(parentTool),
    });
    const active = registry.start(
      host({ parent }),
      registry.create(spec({ tools: ["mcp__a__a.b*"] })),
      "task",
    );
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    assert.deepEqual([...sessions[0].tools.keys()], ["mcp__a__a.b", "mcp__a__a.b_extra"]);
    sessions[0].finish();
    await delivery.awaitRuns([active]);
  });

  it("keeps the first declarations on repeat dispatch", async () => {
    const tools = [parentTool("mcp__a__ping")];
    const parent = parentContext({ tools });
    const id = registry.create(spec({ tools: ["mcp__a__*"] }));
    for (let turn = 1; turn <= 2; turn++) {
      if (turn === 2) tools.push(parentTool("mcp__a__write"));
      const active = registry.start(host({ parent }), id, `turn ${turn}`);
      await waitFor(() => assert.equal(sessions[0]?.prompt.mock.callCount(), turn));
      assert.deepEqual([...sessions[0].tools.keys()], ["mcp__a__ping"]);
      sessions[0].finish();
      await delivery.awaitRuns([active]);
    }
  });

  for (const isError of [false, true]) {
    it(`forwards execution to the latest parent context with isError=${isError}`, async () => {
      const name = "mcp__a__ping";
      const oldParent = parentContext({ tools: [parentTool(name)] });
      const oldParentExecute = mock.method(oldParent, "executeTool");
      const nextParent = parentContext({ tools: [parentTool(name)] });
      const nextParentExecute = mock.method(nextParent, "executeTool");
      const id = registry.create(spec({ tools: [name] }));
      const first = registry.start(host({ parent: oldParent }), id, "first");
      await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
      const tool = sessions[0].tools.get(name);
      if (!tool) throw new Error("Parent tool was not registered");
      await tool.execute("child-first", { value: "first" }, undefined, undefined, parentContext());
      assert.equal(oldParentExecute.mock.callCount(), 1);
      sessions[0].finish();
      await delivery.awaitRuns([first]);
      const second = registry.start(host({ parent: nextParent }), id, "next");
      await waitFor(() => assert.equal(sessions[0].prompt.mock.callCount(), 2));
      const args = { value: "next" };
      const signal = new AbortController().signal;
      const onUpdate = mock.fn();
      const result = {
        content: [{ type: "text" as const, text: "Nested result" }],
        details: { value: 42 },
        structuredContent: { value: 42 },
        terminate: true,
        isError: !isError,
        usage: usage(),
      };
      nextParentExecute.mock.mockImplementationOnce(async () => ({
        toolCall: { type: "toolCall", id: "parent/1", name, arguments: args },
        result,
        isError,
      }));
      const forwarded = await tool.execute("child-next", args, signal, onUpdate, parentContext());
      assert.deepEqual(forwarded, { ...result, isError });
      assert.deepEqual(forwarded.usage, usage());
      assert.equal(forwarded.content, result.content);
      assert.equal(forwarded.details, result.details);
      assert.equal(forwarded.structuredContent, result.structuredContent);
      assert.deepEqual(result.usage, usage());
      assert.deepEqual(
        nextParentExecute.mock.calls.map((call) => call.arguments),
        [
          [
            name,
            args,
            {
              signal,
              onUpdate,
            },
          ],
        ],
      );
      assert.equal(nextParentExecute.mock.calls[0].arguments[1], args);
      assert.equal(oldParentExecute.mock.callCount(), 1);
      assert.equal(sessions[0].tools.get(name), tool);
      sessions[0].finish();
      await delivery.awaitRuns([second]);
    });
  }

  it("retains forwarded tool usage for a background run", async () => {
    const name = "mcp__a__ping";
    const parent = parentContext({ tools: [parentTool(name)] });
    const parentExecute = mock.method(parent, "executeTool");
    const id = registry.create(spec({ tools: [name] }));
    const active = registry.start(host({ parent }), id, "task");
    await waitFor(() => assert.ok(sessions[0]?.prompt.mock.callCount()));
    const tool = sessions[0].tools.get(name);
    if (!tool) throw new Error("Parent tool was not registered");
    parentExecute.mock.mockImplementationOnce(async () => ({
      toolCall: { type: "toolCall", id: "parent/1", name, arguments: {} },
      result: { content: [{ type: "text", text: "ok" }], details: {}, usage: usage(2) },
      isError: false,
    }));
    const forwarded = await tool.execute("child-bg", {}, undefined, undefined, parentContext());
    assert.deepEqual(forwarded.usage, usage(2));
    sessions[0].finish();
    await delivery.awaitRuns([active]);
  });
});
