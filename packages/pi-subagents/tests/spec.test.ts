import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../src/agents.js";
import { readModelChoices } from "../src/models.js";
import { resolveSpec } from "../src/spec.js";
import { model, modelRegistry } from "./fixtures.js";

vi.mock("../src/models.js", () => ({ readModelChoices: vi.fn() }));

type NewRun = Parameters<typeof resolveSpec>[0];
type Inherited = Parameters<typeof resolveSpec>[2];

function resolveWithAgent(item: NewRun, agent: AgentDefinition | undefined, from: Inherited) {
  return resolveSpec(item, { agent, tools: ["read", "bash"] }, from);
}

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: "researcher",
    description: "Research tasks",
    role: "Agent role",
    scope: "user",
    ...overrides,
  };
}

describe("resolveSpec", () => {
  let inherited: Inherited;

  beforeEach(() => {
    inherited = {
      cwd: resolve("workspace"),
      trusted: true,
      model: model("parent"),
      models: modelRegistry([model("parent"), model("agent"), model("item")]),
      thinking: "medium",
    };
    vi.mocked(readModelChoices).mockReturnValue([]);
  });

  it("inherits scope and derives a name from the normalized task without an agent", () => {
    expect(
      resolveWithAgent(
        { task: "  Inspect\n the code and report all findings  " },
        undefined,
        inherited,
      ),
    ).toEqual({
      name: "Inspect the code and rep...",
      agent: undefined,
      cwd: inherited.cwd,
      role: undefined,
      model: "openai/parent",
      thinking: "medium",
      tools: ["read", "bash"],
    });
  });

  it("uses the agent name unless the item supplies a name", () => {
    const preset = agent();
    expect(resolveWithAgent({ task: "inspect" }, preset, inherited)).toMatchObject({
      name: "researcher",
      agent: "researcher",
    });
    expect(resolveWithAgent({ task: "inspect", name: "custom" }, preset, inherited)).toMatchObject({
      name: "custom",
      agent: "researcher",
    });
  });

  it.each([
    { name: "", preset: agent(), expected: "researcher" },
    { name: " \t\n ", preset: undefined, expected: "Inspect the code and rep..." },
    { name: "  scout ", preset: agent(), expected: "scout" },
    { name: "custom", preset: agent(), expected: "custom" },
  ])("resolves explicit name $name to $expected", ({ name, preset, expected }) => {
    expect(
      resolveWithAgent(
        { task: "  Inspect\n the code and report all findings  ", name },
        preset,
        inherited,
      ).name,
    ).toBe(expected);
  });

  it.each([
    ["Agent role", "Item role", "Agent role\n\nItem role"],
    ["Agent role", undefined, "Agent role"],
    ["", "Item role", "Item role"],
    ["", undefined, undefined],
  ] as const)("joins agent role %j and item role %j", (agentRole, itemRole, expected) => {
    expect(
      resolveWithAgent({ task: "inspect", role: itemRole }, agent({ role: agentRole }), inherited)
        .role,
    ).toBe(expected);
  });

  it.each([
    { cwd: undefined, expected: resolve("workspace") },
    { cwd: join("nested", "..", "child"), expected: resolve("workspace", "child") },
    { cwd: resolve("elsewhere"), expected: resolve("elsewhere") },
  ])("resolves cwd=$cwd against the inherited directory", ({ cwd, expected }) => {
    expect(resolveWithAgent({ task: "inspect", cwd }, undefined, inherited).cwd).toBe(expected);
  });

  it.each([
    { itemModel: "item", agentModel: "agent", expected: "openai/item" },
    { itemModel: undefined, agentModel: "agent", expected: "openai/agent" },
    { itemModel: undefined, agentModel: undefined, expected: "openai/parent" },
  ])(
    "prefers item model $itemModel over agent model $agentModel and inheritance",
    ({ itemModel, agentModel, expected }) => {
      expect(
        resolveWithAgent(
          { task: "inspect", model: itemModel },
          agent({ model: agentModel }),
          inherited,
        ).model,
      ).toBe(expected);
    },
  );

  it.each([
    {
      label: "item over agent and list",
      item: { thinking: "off" },
      preset: { model: "agent", thinking: "low" },
      expected: "off",
    },
    {
      label: "agent over list",
      item: {},
      preset: { model: "agent", thinking: "off" },
      expected: "off",
    },
    {
      label: "agent thinking with item model",
      item: { model: "item" },
      preset: { model: "agent", thinking: "low" },
      expected: "low",
    },
    {
      label: "listed item model",
      item: { model: "item" },
      preset: { model: "agent" },
      expected: "high",
    },
    {
      label: "listed agent model",
      item: {},
      preset: { model: "agent" },
      expected: "low",
    },
    {
      label: "unlisted selected model",
      item: { model: "parent" },
      preset: {},
      expected: "medium",
    },
    {
      label: "inheritance without selecting a model",
      item: {},
      preset: {},
      expected: "medium",
    },
  ] satisfies Array<{
    label: string;
    item: Partial<NewRun>;
    preset: Partial<AgentDefinition>;
    expected: Inherited["thinking"];
  }>)("resolves thinking from $label", ({ item, preset, expected }) => {
    vi.mocked(readModelChoices).mockReturnValue([
      { ref: "openai/item", description: "Item model", thinking: "high" },
      { ref: "openai/agent", description: "Agent model", thinking: "low" },
    ]);
    inherited.model = model("item");
    expect(resolveWithAgent({ task: "inspect", ...item }, agent(preset), inherited).thinking).toBe(
      expected,
    );
  });

  it.each([false, true])("reads choices using inherited cwd and trust, trusted=%s", (trusted) => {
    inherited.trusted = trusted;
    vi.mocked(readModelChoices).mockReturnValue([
      { ref: "openai/item", description: "No thinking preset" },
    ]);
    expect(
      resolveWithAgent({ task: "inspect", model: "item", cwd: "child" }, undefined, inherited)
        .thinking,
    ).toBe("medium");
    expect(readModelChoices).toHaveBeenCalledExactlyOnceWith(inherited.cwd, trusted);
  });

  it.each([
    { reasoning: true, expected: "high" },
    { reasoning: false, expected: "off" },
  ])(
    "clamps thinking to the selected model's capabilities, reasoning=$reasoning",
    ({ reasoning, expected }) => {
      inherited.models = modelRegistry([{ ...model("item"), reasoning }]);
      expect(
        resolveWithAgent(
          { task: "inspect", model: "item", thinking: "xhigh" },
          undefined,
          inherited,
        ),
      ).toMatchObject({
        model: "openai/item",
        thinking: expected,
      });
    },
  );

  it("keeps inherited thinking when no model is available", () => {
    inherited.model = undefined;
    inherited.thinking = "xhigh";
    expect(resolveWithAgent({ task: "inspect" }, undefined, inherited)).toMatchObject({
      model: undefined,
      thinking: "xhigh",
    });
  });
});
