import assert from "node:assert/strict";
import type { AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { TestContext } from "node:test";
import { createToolContext } from "./tool-call.testing.ts";

export type SessionCommand = ExtensionToolContext["executeTool"];

type CommandResult = Omit<AgentToolResult<unknown>, "details"> & {
  readonly details?: unknown;
};

export function commandCompletion(
  result: CommandResult,
  isError = false,
  terminate?: boolean,
  structuredContent?: AgentToolResult<unknown>["structuredContent"],
): AgentToolCallOutcome {
  return {
    toolCall: { type: "toolCall", id: "test/1", name: "bash", arguments: {} },
    result: {
      ...result,
      details: result.details ?? {},
      ...(terminate === undefined ? {} : { terminate }),
      ...(structuredContent === undefined ? {} : { structuredContent }),
    },
    isError,
  };
}

/** Check the framing separately, then compare every original block with Bash's result. */
export function commandBlocks(result: Pick<AgentToolResult<unknown>, "content">) {
  const [, first, ...rest] = result.content;
  if (!first) return [];
  assert.equal(first.type, "text");
  const label = "Command output:";
  if (first.text === label) {
    assert.equal(rest[0]?.type, "image");
    return rest;
  }
  assert.ok(first.text.startsWith(label + "\n"));
  return [{ ...first, text: first.text.slice(label.length + 1) }, ...rest];
}

export function commandOutput(
  result: Pick<AgentToolResult<unknown>, "content">,
): string | undefined {
  const [payload] = commandBlocks(result);
  return payload?.type === "text" ? payload.text : undefined;
}

export async function createFusionContext(
  cwd: string,
  t: TestContext,
  executeTool: ExtensionToolContext["executeTool"],
  mode: ExtensionToolContext["mode"] = "json",
) {
  const context = await createToolContext(cwd, t, mode);
  return { ...context, executeTool };
}
