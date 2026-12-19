import "../setup.testing.ts";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { beforeEach, describe, it, mock } from "node:test";
import type { AgentDefinition } from "./agents.ts";
import { model, modelRegistry } from "../fixtures.testing.ts";

import * as models from "./models.ts";

const readModelChoices = mock.fn<typeof models.readModelChoices>(() => []);
mock.module("./models.ts", { namedExports: { ...models, readModelChoices } });
const { resolveSpec } = await import("./spec.ts");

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
    readModelChoices.mock.restore();
    readModelChoices.mock.resetCalls();
  });

  it("inherits scope and derives a name from the normalized task without an agent", () => {
    assert.deepEqual(
      resolveWithAgent(
        { task: "  Inspect\n the code and report all findings  " },
        undefined,
        inherited,
      ),
      {
        name: "Inspect the code and rep...",
        agent: undefined,
        cwd: inherited.cwd,
        role: undefined,
        model: "openai/parent",
        thinking: "medium",
        tools: ["read", "bash"],
      },
    );
  });

  it("uses the agent name unless the item supplies a name", () => {
    const preset = agent();
    assert.partialDeepStrictEqual(resolveWithAgent({ task: "inspect" }, preset, inherited), {
      name: "researcher",
      agent: "researcher",
    });
    assert.partialDeepStrictEqual(
      resolveWithAgent({ task: "inspect", name: "custom" }, preset, inherited),
      {
        name: "custom",
        agent: "researcher",
      },
    );
  });

  for (const row of [
    { name: "", preset: agent(), expected: "researcher" },
    { name: " \t\n ", preset: undefined, expected: "Inspect the code and rep..." },
    { name: "  scout ", preset: agent(), expected: "scout" },
    { name: "custom", preset: agent(), expected: "custom" },
  ]) {
    it(`resolves explicit name ${JSON.stringify(row.name)} to ${JSON.stringify(row.expected)}`, () => {
      const { name, preset, expected } = row;
      assert.equal(
        resolveWithAgent(
          { task: "  Inspect\n the code and report all findings  ", name },
          preset,
          inherited,
        ).name,
        expected,
      );
    });
  }

  for (const [agentRole, itemRole, expected] of [
    ["Agent role", "Item role", "Agent role\n\nItem role"],
    ["Agent role", undefined, "Agent role"],
    ["", "Item role", "Item role"],
    ["", undefined, undefined],
  ] as const) {
    it(`joins agent role ${JSON.stringify(agentRole)} and item role ${JSON.stringify(itemRole)}`, () => {
      assert.equal(
        resolveWithAgent({ task: "inspect", role: itemRole }, agent({ role: agentRole }), inherited)
          .role,
        expected,
      );
    });
  }

  for (const row of [
    { cwd: undefined, expected: resolve("workspace") },
    { cwd: join("nested", "..", "child"), expected: resolve("workspace", "child") },
    { cwd: resolve("elsewhere"), expected: resolve("elsewhere") },
  ]) {
    it(`resolves cwd=${JSON.stringify(row.cwd)} against the inherited directory`, () => {
      const { cwd, expected } = row;
      assert.equal(resolveWithAgent({ task: "inspect", cwd }, undefined, inherited).cwd, expected);
    });
  }

  for (const row of [
    { itemModel: "item", agentModel: "agent", expected: "openai/item" },
    { itemModel: undefined, agentModel: "agent", expected: "openai/agent" },
    { itemModel: undefined, agentModel: undefined, expected: "openai/parent" },
  ]) {
    it(`prefers item model ${JSON.stringify(row.itemModel)} over agent model ${JSON.stringify(row.agentModel)} and inheritance`, () => {
      const { itemModel, agentModel, expected } = row;
      assert.equal(
        resolveWithAgent(
          { task: "inspect", model: itemModel },
          agent({ model: agentModel }),
          inherited,
        ).model,
        expected,
      );
    });
  }

  for (const row of [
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
  }>) {
    it(`resolves thinking from ${JSON.stringify(row.label)}`, () => {
      const { item, preset, expected } = row;
      readModelChoices.mock.mockImplementation(() => [
        { ref: "openai/item", description: "Item model", thinking: "high" },
        { ref: "openai/agent", description: "Agent model", thinking: "low" },
      ]);
      inherited.model = model("item");
      assert.equal(
        resolveWithAgent({ task: "inspect", ...item }, agent(preset), inherited).thinking,
        expected,
      );
    });
  }

  for (const trusted of [false, true]) {
    it(`reads choices using inherited cwd and trust, trusted=${trusted}`, () => {
      inherited.trusted = trusted;
      readModelChoices.mock.mockImplementation(() => [
        { ref: "openai/item", description: "No thinking preset" },
      ]);
      assert.equal(
        resolveWithAgent({ task: "inspect", model: "item", cwd: "child" }, undefined, inherited)
          .thinking,
        "medium",
      );
      assert.deepEqual(
        readModelChoices.mock.calls.map((call) => call.arguments),
        [[inherited.cwd, trusted]],
      );
    });
  }

  for (const row of [
    { reasoning: true, expected: "high" },
    { reasoning: false, expected: "off" },
  ]) {
    it(`clamps thinking to the selected model's capabilities, reasoning=${JSON.stringify(row.reasoning)}`, () => {
      const { reasoning, expected } = row;
      inherited.models = modelRegistry([{ ...model("item"), reasoning }]);
      assert.partialDeepStrictEqual(
        resolveWithAgent(
          { task: "inspect", model: "item", thinking: "xhigh" },
          undefined,
          inherited,
        ),
        {
          model: "openai/item",
          thinking: expected,
        },
      );
    });
  }

  it("keeps inherited thinking when no model is available", () => {
    inherited.model = undefined;
    inherited.thinking = "xhigh";
    assert.partialDeepStrictEqual(resolveWithAgent({ task: "inspect" }, undefined, inherited), {
      model: undefined,
      thinking: "xhigh",
    });
  });
});
