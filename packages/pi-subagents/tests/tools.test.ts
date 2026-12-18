import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Delivery } from "../src/delivery.js";
import { isMcpTool } from "../src/mcp.js";
import { SubagentRegistry } from "../src/runner.js";
import { host, parentContext, spec, usage } from "./fixtures.js";
import { sessions } from "./sdk-mock.js";

describe("isMcpTool", () => {
  it.each([
    "mcp__a__ping",
    "mcp__",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
  ])("recognizes %s", (name) => expect(isMcpTool(name)).toBe(true));
  it.each(["read", "mcp_a", "prefix_mcp__a", "list_mcp_resources_extra"])("rejects %s", (name) =>
    expect(isMcpTool(name)).toBe(false),
  );
});

function parentTool(name: string): ExtensionToolContext["tools"][number] {
  return {
    name,
    label: `Label ${name}`,
    description: `Description ${name}`,
    parameters: Type.Object({ value: Type.String() }),
    outputSchema: Type.Object({ value: Type.Number() }),
    execute: vi.fn(async () => ({ content: [], details: {} })),
  };
}

describe("ParentTools through the session extension", () => {
  let registry: SubagentRegistry;
  let delivery: Delivery;
  beforeEach(() => {
    delivery = new Delivery(vi.fn());
    registry = new SubagentRegistry(vi.fn(), vi.fn(), delivery);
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

  it.each([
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
  ])("registers only allowed MCP tools for $tools", async ({ tools, expected }) => {
    const parent = parentContext({ tools: names.map(parentTool) });
    const active = registry.start(host({ parent }), registry.create(spec({ tools })), "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect([...sessions[0].tools.keys()]).toEqual(expected);
    for (const name of expected) {
      const original = parent.tools.find((tool) => tool.name === name);
      const registered = sessions[0].tools.get(name);
      expect(registered).toMatchObject({
        name,
        label: original?.label,
        description: original?.description,
      });
      expect(registered?.parameters).toBe(original?.parameters);
      expect(registered?.outputSchema).toBe(original?.outputSchema);
      expect(registered).not.toHaveProperty("exposure");
    }
    sessions[0].finish();
    await delivery.awaitRuns([active]);
  });

  it("treats glob punctuation literally and matches whole tool names", async () => {
    const parent = parentContext({
      tools: ["mcp__a__a.b", "mcp__a__axb", "mcp__a__a.b_extra", "mcp__a__xa.b"].map(parentTool),
    });
    const active = registry.start(
      host({ parent }),
      registry.create(spec({ tools: ["mcp__a__a.b*"] })),
      "task",
    );
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    expect([...sessions[0].tools.keys()]).toEqual(["mcp__a__a.b", "mcp__a__a.b_extra"]);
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
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalledTimes(turn));
      expect([...sessions[0].tools.keys()]).toEqual(["mcp__a__ping"]);
      sessions[0].finish();
      await delivery.awaitRuns([active]);
    }
  });

  it.each([false, true])(
    "forwards execution to the latest parent context with isError=%s",
    async (isError) => {
      const name = "mcp__a__ping";
      const oldParent = parentContext({ tools: [parentTool(name)] });
      const nextParent = parentContext({ tools: [parentTool(name)] });
      const id = registry.create(spec({ tools: [name] }));
      const first = registry.start(host({ parent: oldParent }), id, "first");
      await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
      const tool = sessions[0].tools.get(name);
      if (!tool) throw new Error("Parent tool was not registered");
      await tool.execute("child-first", { value: "first" }, undefined, undefined, parentContext());
      expect(oldParent.executeTool).toHaveBeenCalledTimes(1);
      sessions[0].finish();
      await delivery.awaitRuns([first]);
      const second = registry.start(host({ parent: nextParent }), id, "next");
      await vi.waitFor(() => expect(sessions[0].prompt).toHaveBeenCalledTimes(2));
      const args = { value: "next" };
      const signal = new AbortController().signal;
      const onUpdate = vi.fn();
      const result = {
        content: [{ type: "text" as const, text: "Nested result" }],
        details: { value: 42 },
        structuredContent: { value: 42 },
        terminate: true,
        isError: !isError,
        usage: usage(),
      };
      vi.mocked(nextParent.executeTool).mockResolvedValueOnce({
        toolCall: { type: "toolCall", id: "parent/1", name, arguments: args },
        result,
        isError,
      });
      const forwarded = await tool.execute("child-next", args, signal, onUpdate, parentContext());
      expect(forwarded).toEqual({ ...result, isError });
      expect(forwarded.usage).toEqual(usage());
      expect(forwarded.content).toBe(result.content);
      expect(forwarded.details).toBe(result.details);
      expect(forwarded.structuredContent).toBe(result.structuredContent);
      expect(result.usage).toEqual(usage());
      expect(nextParent.executeTool).toHaveBeenCalledExactlyOnceWith(name, args, {
        signal,
        onUpdate,
      });
      expect(vi.mocked(nextParent.executeTool).mock.calls[0][1]).toBe(args);
      expect(oldParent.executeTool).toHaveBeenCalledTimes(1);
      expect(sessions[0].tools.get(name)).toBe(tool);
      sessions[0].finish();
      await delivery.awaitRuns([second]);
    },
  );

  it("retains forwarded tool usage for a background run", async () => {
    const name = "mcp__a__ping";
    const parent = parentContext({ tools: [parentTool(name)] });
    const id = registry.create(spec({ tools: [name] }));
    const active = registry.start(host({ parent }), id, "task");
    await vi.waitFor(() => expect(sessions[0]?.prompt).toHaveBeenCalled());
    const tool = sessions[0].tools.get(name);
    if (!tool) throw new Error("Parent tool was not registered");
    vi.mocked(parent.executeTool).mockResolvedValueOnce({
      toolCall: { type: "toolCall", id: "parent/1", name, arguments: {} },
      result: { content: [{ type: "text", text: "ok" }], details: {}, usage: usage(2) },
      isError: false,
    });
    const forwarded = await tool.execute("child-bg", {}, undefined, undefined, parentContext());
    expect(forwarded.usage).toEqual(usage(2));
    sessions[0].finish();
    await delivery.awaitRuns([active]);
  });
});
