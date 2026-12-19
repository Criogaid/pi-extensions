import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { type AgentDefinition, discoverAgents } from "../agents.ts";
import { errorToolResult, SubagentError } from "../errors.ts";
import { mcpReach } from "../mcp.ts";
import { CONTROL_TOOL, SUBAGENT_TOOL } from "../names.ts";
import { SubagentOutputSchema } from "../output.ts";
import { inlineText, renderRuns } from "../render/cards.ts";
import { oneLine, preview } from "../../core/text.ts";
import { type SubagentDetails, snapshot } from "../report.ts";
import { MAX_CONCURRENT_RUNS, type SubagentRegistry } from "../runner.ts";
import { type NewRun, RunSchema, resolveSpec, resolveTools, runTarget } from "../spec.ts";

import type { SubagentRuntime } from "../runtime.ts";
import { textResult } from "../tool-results.ts";

const MAX_RUNS_PER_CALL = 8;
/** Run fields fixed when a session is created; a continued run takes only its task. */
const SESSION_SETTINGS = ["agent", "name", "role", "cwd", "model", "thinking", "tools"] as const;

const SubagentParams = Type.Object(
  {
    runs: Type.Array(RunSchema, {
      minItems: 1,
      maxItems: MAX_RUNS_PER_CALL,
      description: `Tasks to dispatch, run in parallel (at most ${MAX_CONCURRENT_RUNS} at once). Each result names its session id for later continuation.`,
    }),
  },
  { additionalProperties: false },
);

function checkDirectory(path: string): "ok" | "missing" | "not_directory" {
  try {
    return statSync(path).isDirectory() ? "ok" : "not_directory";
  } catch {
    return "missing";
  }
}

function findAgent(agents: AgentDefinition[], name: string, problems: string[]): AgentDefinition {
  const agent = agents.find((candidate) => candidate.name === name);
  if (agent) return agent;
  const skipped = problems.length
    ? ` Agent files skipped as invalid, one of which may be it:\n${problems.join("\n")}\n`
    : " ";
  throw new SubagentError(
    "UNKNOWN_AGENT",
    `Unknown agent "${name}".${skipped}${CONTROL_TOOL} agents lists them.`,
    {
      agent: name,
    },
  );
}

/** Which MCP tools a `subagent` call may need, so Pi finishes connecting their servers before it runs. */
function* reachedScopes(
  runs: readonly NewRun[],
  registry: SubagentRegistry,
  ctx: ExtensionContext | undefined,
  activeTools: readonly string[],
): Iterable<readonly string[] | "all"> {
  for (const run of runs) {
    const target = runTarget(run);
    if (target.kind === "continue") {
      yield registry.toolScope(target.id) ?? [];
      continue;
    }
    const agentName = target.tools === undefined ? target.agent : undefined;
    if (agentName && !ctx) {
      yield "all";
      return;
    }
    const agent =
      agentName && ctx
        ? discoverAgents(ctx.cwd, ctx.isProjectTrusted(), []).find(
            (item) => item.name === agentName,
          )
        : undefined;
    yield resolveTools(target, agent, activeTools);
  }
}

export function registerSubagentTool(pi: ExtensionAPI, runtime: SubagentRuntime): void {
  // ---- subagent: dispatch new or continued sessions ----

  pi.registerTool({
    name: SUBAGENT_TOOL,
    label: "Subagent",
    description: `Start isolated subagent sessions or continue them by id. Returns a batch dispatchId and session ids immediately. Continue independent work. When only the results remain, end your turn with a progress update. Pi automatically collects outstanding results and resumes you once.`,
    promptSnippet: "Start or continue isolated subagent sessions that run in the background",
    parameters: SubagentParams,
    outputSchema: SubagentOutputSchema,
    // Runs other models; each tool call a subagent makes passes the host's own checks.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    reachesTools(input) {
      // Pi can execute arguments mutated by a tool_call handler without revalidating them.
      if (!Check(SubagentParams, input)) return "all";
      return mcpReach(
        reachedScopes(input.runs, runtime.registry, runtime.context, pi.getActiveTools()),
      );
    },

    async execute(
      toolCallId,
      params,
      signal,
      _onUpdate,
      ctx,
    ): Promise<AgentToolResult<SubagentDetails>> {
      signal?.throwIfAborted();
      try {
        const host = runtime.hostOf(ctx, toolCallId);
        // Every run is checked before any starts, so a bad entry starts nothing.
        const continued = new Set<string>();
        let found: AgentDefinition[] | undefined;
        const problems: string[] = [];
        const agents = () => {
          found ??= discoverAgents(ctx.cwd, ctx.isProjectTrusted(), problems);
          return found;
        };
        const opens = params.runs.map((item, index): (() => string) => {
          if (!item.task.trim()) {
            throw new SubagentError(
              "INVALID_ARGUMENTS",
              `Run ${index + 1} has a blank task; say what it should do.`,
            );
          }
          const target = runTarget(item);
          if (target.kind === "continue") {
            const { id } = target;
            runtime.registry.checkContinuable(host, id);
            if (continued.has(id)) {
              throw new SubagentError(
                "INVALID_ARGUMENTS",
                `Subagent session ${id} is listed more than once.`,
                {
                  session: id,
                },
              );
            }
            const fixed = SESSION_SETTINGS.filter((key) => item[key] !== undefined);
            if (fixed.length > 0) {
              throw new SubagentError(
                "INVALID_ARGUMENTS",
                `Subagent session ${id} keeps its own ${fixed.join(", ")}; continue it with only a task, or start a new session.`,
                { session: id },
              );
            }
            continued.add(id);
            return () => id;
          }
          const agent = target.agent ? findAgent(agents(), target.agent, problems) : undefined;
          const tools = resolveTools(target, agent, pi.getActiveTools());
          const spec = resolveSpec(
            item,
            { agent, tools },
            {
              cwd: ctx.cwd,
              trusted: ctx.isProjectTrusted(),
              model: ctx.model,
              models: ctx.modelRegistry,
              thinking: pi.getThinkingLevel(),
            },
          );
          // A directory that is not there would otherwise cost a model call and end as a finished run.
          if (item.cwd) {
            const cwdState = checkDirectory(spec.cwd);
            if (cwdState !== "ok") {
              throw new SubagentError(
                cwdState === "missing" ? "PATH_NOT_FOUND" : "INVALID_ARGUMENTS",
                `Run ${index + 1}: cwd ${spec.cwd} is not a directory.`,
                { cwd: spec.cwd },
              );
            }
          }
          return () => runtime.registry.create(spec);
        });
        const dispatchId = randomUUID().slice(0, 8);
        const sessionIds = opens.map((open) => open());
        const runs = params.runs.map(
          (item, index) =>
            runtime.registry.start(host, sessionIds[index], item.task, dispatchId).run,
        );
        const list = runs.map((run) => `- ${oneLine(run.name)}: session ${run.session}`).join("\n");
        const noun = runs.length === 1 ? "run" : "runs";
        return {
          content: [
            {
              type: "text",
              text: `Started ${runs.length} background ${noun} (dispatchId ${dispatchId})\n${list}\n\nUnclaimed results arrive together when you end your turn. Use ${CONTROL_TOOL} to wait early.`,
            },
          ],
          details: snapshot(runs),
          structuredContent: {
            dispatchId,
            sessions: runs.map((run) => run.session),
          },
        };
      } catch (error) {
        if (!(error instanceof SubagentError)) throw error;
        const { code, message, facts } = error;
        return errorToolResult(code, message, { runs: [] }, facts);
      }
    },

    renderCall(args, theme) {
      const runs = args.runs ?? [];
      let text = theme.fg("toolTitle", theme.bold("subagent "));
      text += theme.fg("accent", runs.length === 1 ? "1 run" : `${runs.length} runs`);
      for (const run of runs.slice(0, 3)) {
        const label = run.session ? `↻ ${run.session}` : (run.name ?? run.agent ?? "new");
        const scope = [
          run.agent && `agent ${run.agent}`,
          run.model,
          run.tools && `${run.tools.length} tools`,
          run.role && "role",
        ].filter(Boolean);
        text += `\n  ${theme.fg("accent", inlineText(label))}${theme.fg("dim", ` ${inlineText(preview(run.task ?? "...", 60))}`)}`;
        if (scope.length > 0) text += theme.fg("muted", ` (${inlineText(scope.join(", "))})`);
      }
      if (runs.length > 3) text += `\n  ${theme.fg("muted", `... +${runs.length - 3} more`)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme, context) {
      // Pi gives a failed call (invalid arguments, blocked, thrown) empty details.
      const runs = result.details?.runs;
      return runs?.length
        ? renderRuns(runs, expanded, theme, context)
        : textResult(result.content, theme);
    },
  });
}
