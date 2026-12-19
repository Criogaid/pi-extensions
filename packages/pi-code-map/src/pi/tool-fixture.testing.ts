import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import registerCodeMap from "../index.ts";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

export function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-code-map-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  });
  const tools = new Map<string, RegisteredTool>();
  const pi: Pick<ExtensionAPI, "registerTool" | "on"> = {
    registerTool(tool) {
      // The adapter validates the argument shape for each tool on execution.
      tools.set(tool.name, tool as RegisteredTool);
    },
    on() {
      return () => {};
    },
  };
  // These are the only host methods and context fields used by the adapter.
  registerCodeMap(pi as ExtensionAPI);
  const ctx = { cwd, isProjectTrusted: () => false } as ExtensionToolContext;
  return {
    cwd,
    tools,
    ctx,
    write: (path: string, source: string) => writeFileSync(join(cwd, path), source),
    async run(name: "outline" | "locate" | "read_slice", params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool?.outputSchema);
      const result = await tool.execute(name, params, undefined, undefined, ctx);
      const block = result.content[0];
      assert.equal(block.type, "text");
      assert.equal(result.content.length, 1);
      assert.ok(
        Value.Check(tool.outputSchema, result.structuredContent),
        name + " result must match outputSchema",
      );
      return { ...result, text: block.text, data: result.structuredContent };
    },
  };
}

export function record(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "expected a record");
}

export function checkError(value: unknown, code: string) {
  record(value);
  assert.equal(value.error, code);
  assert.ok(typeof value.message === "string" && value.message.trim());
  for (const key of ["ok", "text", "rendered"]) assert.ok(!(key in value), key);
}
