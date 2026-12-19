/** Run input and the scope of new and restored subagent sessions. */

import { resolve } from "node:path";
import { type Api, clampThinkingLevel, type Model, StringEnum } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check, Errors } from "typebox/value";
import type { AgentDefinition } from "./agents.ts";
import { SubagentError } from "./errors.ts";
import { isMcpTool } from "./mcp.ts";
import { modelByRef, modelRef, readModelChoices, resolveModel } from "./models.ts";
import { CONTROL_TOOL, OWN_TOOLS, THINKING_LEVELS } from "./names.ts";
import { preview } from "../core/text.ts";

/** Pi's string enum (a plain `enum` schema, which every provider accepts), typed the same in every Pi version. */
export function stringEnum<const T extends readonly string[]>(
  values: T,
  options?: { description?: string },
) {
  return Type.Unsafe<T[number]>(StringEnum(values, options));
}

const ThinkingSchema = stringEnum(THINKING_LEVELS, {
  description:
    "Thinking level for a new session. A level its model does not support becomes the nearest one it does, as in Pi. Default: the current level.",
});

export const RunSchema = Type.Object({
  task: Type.String({
    description:
      "Instructions for the subagent. A new session knows nothing about this conversation, so include the context it needs.",
  }),
  session: Type.Optional(
    Type.String({
      description:
        "Id of an existing subagent session to continue with its full prior conversation and its own model, thinking level, tools and role; give only task with it. Omit to start a new session.",
    }),
  ),
  agent: Type.Optional(
    Type.String({
      description: `Agent to start a new session as (${CONTROL_TOOL} agents lists them): its definition gives the role, model, thinking level and tools. Fields given here override it; role is appended to its role.`,
    }),
  ),
  name: Type.Optional(
    Type.String({
      description: "Short label for a new session, shown in the UI. Default: the agent's name.",
    }),
  ),
  role: Type.Optional(
    Type.String({
      description:
        "Role or system instructions appended to a new session's system prompt. Fixed for the session.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        'Model for a new session, as "provider/id" or a unique id. Choose it by what the task needs from the models the user set up, when the system prompt lists them. Default: the current model.',
    }),
  ),
  thinking: Type.Optional(ThinkingSchema),
  tools: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Tools a new session may use: names or "*" patterns (e.g. "mcp__github__*"). Default: your current tools without MCP tools. MCP tools must be named or matched; the subagent gets every MCP tool you can call that they allow, declared directly, and its calls run in this session. Subagents never get the subagent tools.',
    }),
  ),
  cwd: Type.Optional(
    Type.String({ description: "Working directory for a new session. Default: the current one." }),
  ),
});

export type NewRun = Static<typeof RunSchema>;

const sessionSpecSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  cwd: Type.String(),
  tools: Type.Array(Type.String()),
  runtime: Type.Optional(Type.String()),
  file: Type.Optional(Type.String()),
  agent: Type.Optional(Type.String()),
  role: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(stringEnum(THINKING_LEVELS)),
});

/** Everything needed to (re)build a subagent session. Persisted as a custom entry in the parent session. */
export type SessionSpec = Static<typeof sessionSpecSchema>;

export function parseSessionSpec(data: unknown): SessionSpec | string {
  if (Check(sessionSpecSchema, data)) return data;
  return Errors(sessionSpecSchema, data)
    .map((error) => {
      const allowed = error.keyword === "enum" ? ` (${error.params.allowedValues.join(", ")})` : "";
      return `data${error.instancePath} ${error.message}${allowed}`;
    })
    .join(", ");
}

/** Why a session that ran without a session file cannot be opened again; undefined when it can. */
export function lostMemoryHistoryMessage({ id, file, runtime }: SessionSpec): string | undefined {
  if (!file && runtime !== undefined) {
    return `Subagent session ${id} cannot continue: its history lived only in memory. Omit the session field to start a new session.`;
  }
}

type RunTarget =
  | { readonly kind: "continue"; readonly id: string }
  | { readonly kind: "new"; readonly agent?: string; readonly tools?: readonly string[] };

export function runTarget({ session, agent, tools }: NewRun): RunTarget {
  return session ? { kind: "continue", id: session } : { kind: "new", agent, tools };
}

/** What a new session inherits from the main agent. */
interface Inherited {
  cwd: string;
  trusted: boolean;
  model: Model<Api> | undefined;
  models: ModelRegistry;
  thinking: (typeof THINKING_LEVELS)[number];
}

export function resolveTools(
  target: Extract<RunTarget, { kind: "new" }>,
  agent: AgentDefinition | undefined,
  activeTools: readonly string[],
): string[] {
  const tools = target.tools ?? agent?.tools ?? activeTools.filter((name) => !isMcpTool(name));
  return [...new Set(tools)].filter((name) => !OWN_TOOLS.some((own) => own === name));
}

export function resolveSpec(
  item: NewRun,
  { agent, tools }: { agent?: AgentDefinition; tools: string[] },
  from: Inherited,
): Omit<SessionSpec, "id" | "file" | "runtime"> {
  const modifier = tools.find((name) => name.startsWith("+") || name.startsWith("-"));
  if (modifier !== undefined) {
    throw new SubagentError(
      "INVALID_ARGUMENTS",
      `tools does not accept the modifier ${JSON.stringify(modifier)}; use tool names or "*" patterns.`,
    );
  }
  const modelName = item.model ?? agent?.model;
  // The session keeps only the ref, so an inherited model must be the one its ref names too.
  const model = modelName
    ? resolveModel(from.models, modelName)
    : from.model && modelByRef(from.models, modelRef(from.model));
  // A model the user set up with a thinking level runs at it when it was chosen and no level was.
  const listed =
    modelName && model && item.thinking === undefined && agent?.thinking === undefined
      ? readModelChoices(from.cwd, from.trusted).find((choice) => choice.ref === modelRef(model))
      : undefined;
  const thinking = item.thinking ?? agent?.thinking ?? listed?.thinking ?? from.thinking;
  return {
    name: item.name?.trim() || agent?.name || preview(item.task, 24),
    agent: agent?.name,
    cwd: item.cwd ? resolve(from.cwd, item.cwd) : from.cwd,
    role: [agent?.role, item.role].filter(Boolean).join("\n\n") || undefined,
    model: model && modelRef(model),
    // Clamped here as Pi clamps it, so the session records and shows the level it runs with.
    thinking: model ? clampThinkingLevel(model, thinking) : thinking,
    tools,
  };
}
