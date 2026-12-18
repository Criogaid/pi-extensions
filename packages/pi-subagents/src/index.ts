/**
 * pi-subagents: delegate tasks to in-process subagent sessions.
 *
 * Forked from Pi's official examples/extensions/subagent and rebuilt on the SDK:
 * - every subagent is an `AgentSession` persisted by Pi's `SessionManager`; later runs continue it by id;
 * - model, thinking level, tools, role and cwd are chosen when a session is created, and fixed for it;
 * - dispatch returns a batch `dispatchId` and session ids immediately while the runs execute in parallel;
 * - subagents never receive the subagent tools, so they cannot nest.
 *
 * The tool schemas carry the guidance. The package's subagent-workflows skill, which subagents do not get,
 * adds only its name and description to the main agent's system prompt, as Pi lists every skill. The models
 * the user set up for subagents, when there are any, are listed in a section of that prompt.
 */

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { type AgentDefinition, discoverAgents, userAgentsDir } from "./agents.ts";
import { Delivery } from "./delivery.ts";
import { errorToolResult, SubagentError } from "./errors.ts";
import { excludedExtensions, installParentForwarding, mcpReach } from "./mcp.ts";
import { modelsPrompt, readModelChoices } from "./models.ts";
import {
  CONTROL_TOOL,
  MODELS_SECTION,
  RESULT_MESSAGE_TYPE,
  SESSION_ENTRY_TYPE,
  SUBAGENT_TOOL,
} from "./names.ts";
import { ControlOutputSchema, SubagentOutputSchema } from "./output.ts";
import { errorPayload } from "./generated/errors.ts";
import { escapeControls } from "./generated/terminal-text.ts";
import { inlineText, renderResultCard, renderRuns } from "./render.ts";
import {
  listSessions,
  oneLine,
  PEEK_ACTIVITY_COUNT,
  peekSections,
  preview,
  report,
  type SubagentDetails,
  snapshot,
} from "./report.ts";
import {
  type Host,
  MAX_CONCURRENT_RUNS,
  modelRef,
  type RunRecord,
  SubagentRegistry,
} from "./runner.ts";
import {
  type NewRun,
  parseSessionSpec,
  RunSchema,
  resolveSpec,
  resolveTools,
  runTarget,
  type SessionSpec,
  stringEnum,
} from "./spec.ts";
import { StatusDisplay } from "./status.ts";
import { waitOrStop } from "./waiting.ts";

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

const ControlParams = Type.Object({
  action: stringEnum(["list", "agents", "peek", "wait", "stop", "steer"] as const, {
    description:
      "list: subagent sessions with their status. agents: the agents a new session can start as, with what each is for. peek: inspect what running runs are doing now (recent text, tool calls with their state, duration and output so far) when a run appears stalled or before steering/stopping it; it waits for nothing, takes no result and stops nothing—do not use peek to poll. wait: get results early, e.g. for specific sessions or the first to finish. Call directly outside codemode. Otherwise end your turn for automatic delivery. stop: abort runs. steer: give running or queued runs more instructions (a changed fact, a narrower scope, a correction) without stopping them; each gets the message after its current tool calls, before its next model request, and keeps its work.",
  }),
  sessions: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Session ids. Default: every session for list; every running session for peek, stop and steer; every running session and any undelivered finished runs for wait.",
    }),
  ),
  message: Type.Optional(
    Type.String({
      description: "The instructions for steer, required for it.",
    }),
  ),
  until: Type.Optional(
    stringEnum(["all", "any"] as const, {
      description:
        'For wait: "all" blocks until every targeted run finishes; "any" returns as soon as one finishes or has an undelivered result, leaving the rest running with a compact progress summary. Default: "all".',
    }),
  ),
  timeout: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 3600,
      description:
        "Seconds wait blocks at most. When it elapses, finished results and a compact progress summary of unfinished runs return while the rest keep running. Default: no limit.",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 50,
      description: `How many recent activities peek shows per run. Default: ${PEEK_ACTIVITY_COUNT}.`,
    }),
  ),
});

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

function describeAgent(agent: AgentDefinition): string {
  const facts = [
    agent.model,
    agent.thinking,
    agent.tools ? `tools: ${agent.tools.join(", ")}` : "default tools",
  ].filter(Boolean);
  return `- ${agent.name} (${agent.scope}): ${agent.description} [${facts.join("; ")}]`;
}

/** Keep per-session diagnostics in request order, including when every requested id is unknown. */
function sessionResult(
  text: string,
  details: SubagentDetails,
  structuredContent: JsonObject,
  unknownIds: readonly string[],
): AgentToolResult<SubagentDetails> {
  if (unknownIds.length === 0)
    return { content: [{ type: "text", text }], details, structuredContent };
  const single = unknownIds.length === 1;
  return {
    isError: true,
    content: [{ type: "text", text }],
    details,
    structuredContent: errorPayload(
      single ? "UNKNOWN_SESSION" : "BATCH_FAILED",
      single
        ? `Unknown subagent session "${unknownIds[0]}".`
        : `Unknown subagent sessions: ${unknownIds.join(", ")}.`,
      structuredContent,
    ) as JsonObject,
  };
}

/** Render the single text block when there is no run card. */
function textResult(content: AgentToolResult<SubagentDetails>["content"], theme: Theme): Component {
  const first = content[0];
  return new Text(
    theme.fg(
      "toolOutput",
      first?.type === "text" && first.text ? escapeControls(first.text) : "(no output)",
    ),
    0,
    0,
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

export default function (pi: ExtensionAPI) {
  let currentContext: ExtensionContext | undefined;
  // Without a turn, an idle session appends the message to the conversation at once.
  const delivery = new Delivery((runs, triggerTurn) =>
    pi.sendMessage<SubagentDetails>(resultMessage(runs), { deliverAs: "followUp", triggerTurn }),
  );

  const registry = new SubagentRegistry(
    () => {
      delivery.checkInput();
      status.refresh();
    },
    (spec) => pi.appendEntry<SessionSpec>(SESSION_ENTRY_TYPE, spec),
    delivery,
  );

  function resultMessage(runs: RunRecord[]) {
    return {
      customType: RESULT_MESSAGE_TYPE,
      content: `Background subagent${runs.length === 1 ? "" : "s"} finished.\n\n${report(runs)}`,
      display: true,
      details: snapshot(runs),
    };
  }

  const parentCall = installParentForwarding(pi);

  function hostOf(ctx: ExtensionToolContext, toolCallId: string): Host {
    const tools = pi.getAllTools();
    // Built-ins are told apart by source: a third-party `codemode` or `tool_search` replaces Pi's own.
    const builtin = (path: string) => tools.some((tool) => tool.sourceInfo.path === path);
    return {
      modelRegistry: ctx.modelRegistry,
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
      parentSessionFile: ctx.sessionManager.getSessionFile(),
      parentSessionDir: ctx.sessionManager.getSessionDir(),
      builtins: {
        codemode: builtin("builtin:codemode"),
        toolSearch: builtin("builtin:tool-search"),
      },
      parent: parentCall(ctx, toolCallId),
      excludedExtensions: excludedExtensions(tools),
    };
  }

  const status = new StatusDisplay(registry);

  // ---- Lifecycle: sessions follow the parent's branch ----

  const restoreWarningWidget = "subagent-restore-warning";

  /** Release the sessions of the previous branch and take up those recorded on the current one. */
  function followBranch(ctx: ExtensionContext): Promise<void> {
    currentContext = ctx;
    status.attach(ctx.hasUI ? ctx.ui : undefined);
    const specs = new Map<string, SessionSpec>();
    const problems: string[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY_TYPE) continue;
      const spec = parseSessionSpec(entry.data);
      if (typeof spec === "string") problems.push(`${entry.id}: ${spec}`);
      else specs.set(spec.id, spec);
    }
    const message =
      problems.length > 0
        ? `Skipped invalid subagent session records:\n${problems.join("\n")}`
        : undefined;
    if (ctx.mode === "tui") {
      // Pi clears chat after session_tree (interactive-mode.js:1616–1627, 4845–4861).
      // The editor widget survives that redraw (interactive-mode.js:2051–2056).
      ctx.ui.setWidget(
        restoreWarningWidget,
        message ? (_tui, theme) => new Text(theme.fg("warning", message), 1, 0) : undefined,
      );
    } else if (message) {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(`${message}\n`);
    }
    return registry.replaceBranch(specs.values());
  }

  pi.on("session_start", (_event, ctx) => followBranch(ctx));

  // /tree moves to another branch of the same session, without a session_start.
  pi.on("session_tree", (_event, ctx) => followBranch(ctx));

  // ---- Models: the ones the user set up, listed for the main agent each turn ----

  pi.on("before_agent_start", (event, ctx) => {
    currentContext = ctx;
    delivery.started();
    if (!pi.getActiveTools().includes(SUBAGENT_TOOL)) return;
    let section: string | undefined;
    try {
      const choices = readModelChoices(ctx.cwd, ctx.isProjectTrusted());
      if (choices.length > 0) {
        section = modelsPrompt(choices, new Set(ctx.modelRegistry.getAvailable().map(modelRef)));
      }
    } catch (error) {
      section = `The models the user set up for ${SUBAGENT_TOOL} runs could not be read: ${error instanceof Error ? error.message : String(error)} Tell the user. Until it is fixed, a new run that gives a model, or starts an agent that gives one, fails unless the run or its agent also gives thinking; leave model out to use the current one.`;
    }
    if (section) event.systemPromptOptions.sections[MODELS_SECTION] = section;
  });

  // ---- Delivery: background results reach the main agent once, together ----

  pi.on("agent_start", () => delivery.started());

  pi.on("input", () => delivery.inputReceived());

  // turn_end still has the parent's abort signal. Waiting in agent_before_settle would swallow Esc.
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || event.toolResults.length > 0 || event.continue) return;
    return delivery.joinAtTurnEnd(
      registry.activeRuns(),
      () => ctx.hasPendingMessages(),
      ctx.signal,
    );
  });

  pi.on("agent_before_settle", (event) => {
    if (!delivery.hasPending || event.outcome !== "completed") return;
    return {
      entries: [...event.entries, { type: "custom_message", ...resultMessage(delivery.take()) }],
      continue: true,
    };
  });

  // Results that finished after the run's last chance; after Esc they join the conversation without a turn.
  pi.on("agent_settled", (event) => {
    delivery.settled(event.aborted);
  });

  pi.on("session_shutdown", async () => {
    try {
      status.detach();
    } finally {
      await registry.replaceBranch();
    }
  });

  pi.registerMessageRenderer<SubagentDetails>(RESULT_MESSAGE_TYPE, (message, options, theme) =>
    message.details?.runs
      ? renderResultCard(message.details.runs, options.expanded, options.outputPad, theme, options)
      : undefined,
  );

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
      return mcpReach(reachedScopes(input.runs, registry, currentContext, pi.getActiveTools()));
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
        const host = hostOf(ctx, toolCallId);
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
            registry.checkContinuable(host, id);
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
          return () => registry.create(spec);
        });
        const dispatchId = randomUUID().slice(0, 8);
        const sessionIds = opens.map((open) => open());
        const runs = params.runs.map(
          (item, index) => registry.start(host, sessionIds[index], item.task, dispatchId).run,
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

  // ---- subagent_control: list, peek at, wait for, stop or steer sessions ----

  pi.registerTool({
    name: CONTROL_TOOL,
    label: "Subagent control",
    description: `List subagent sessions or agents, peek at what running ones are doing, wait for them, stop them, or steer them with more instructions. Pairs with ${SUBAGENT_TOOL}.`,
    promptSnippet: "List, inspect, wait for, stop or steer subagent sessions",
    parameters: ControlParams,
    outputSchema: ControlOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },

    async execute(
      _toolCallId,
      params,
      signal,
      _onUpdate,
      ctx,
    ): Promise<AgentToolResult<SubagentDetails>> {
      if (params.action === "peek") {
        const ids = params.sessions ?? registry.activeRuns().map((active) => active.run.session);
        if (ids.length === 0) {
          return {
            content: [{ type: "text", text: "No running subagents." }],
            details: { runs: [] },
            structuredContent: { runs: [] },
          };
        }
        const { sections, runs, diagnostics, structuredRuns, uniqueIds, allFailed } = peekSections(
          registry,
          ids,
          params.limit ?? PEEK_ACTIVITY_COUNT,
          Date.now(),
        );
        return sessionResult(
          sections.join("\n\n---\n\n"),
          snapshot(runs, diagnostics),
          { runs: structuredRuns },
          allFailed ? uniqueIds : [],
        );
      }

      if (params.action === "steer") {
        if (!params.message?.trim()) {
          return errorToolResult("INVALID_ARGUMENTS", "steer needs a message.", { runs: [] });
        }
        const ids = params.sessions ?? registry.activeRuns().map((active) => active.run.session);
        if (ids.length === 0) {
          return errorToolResult("NO_RUNNING_SUBAGENTS", "No running subagents.", { runs: [] });
        }
        try {
          const { steered, skipped, failures } = await registry.steer(ids, params.message);
          const facts: JsonObject = {};
          let skippedText = "";
          if (skipped.length > 0) {
            facts.skipped = skipped.map(({ id }) => id);
            const missed = skipped.map(
              ({ name, id }) => `${oneLine(name)} (session ${oneLine(id)})`,
            );
            skippedText = `\n\nDid not get the message (already finished or stopping): ${missed.join(", ")}. Continue them with ${SUBAGENT_TOOL} using their session ids to give further instructions.`;
          }
          if (failures.length > 0) {
            facts.failures = failures.map(({ session, error, message }) => ({
              session,
              error,
              message,
            }));
          }
          const unconfirmed = failures
            .map(
              ({ name, session, message }) =>
                `${oneLine(name)} (session ${oneLine(session)}): ${oneLine(message)}`,
            )
            .join("; ");
          if (steered.length === 0) {
            return errorToolResult(
              "STEER_FAILED",
              `Steering delivery failed and could not be confirmed: ${unconfirmed}.${skippedText}`,
              { runs: [] },
              facts,
            );
          }
          const names = steered.map(
            (run) => `${oneLine(run.name)} (session ${oneLine(run.session)})`,
          );
          let text = `Steered ${names.join(", ")}. Each gets the message after its current tool calls, before its next model request.${skippedText}`;
          if (unconfirmed) text += `\n\nDelivery could not be confirmed: ${unconfirmed}.`;
          return {
            content: [{ type: "text", text }],
            details: { runs: [] },
            structuredContent: { steered: steered.map((run) => run.session), ...facts },
          };
        } catch (error) {
          if (!(error instanceof SubagentError)) throw error;
          const { code, message, facts } = error;
          return errorToolResult(code, message, { runs: [] }, facts);
        }
      }

      if (params.action === "agents") {
        const problems: string[] = [];
        const found = discoverAgents(ctx.cwd, ctx.isProjectTrusted(), problems);
        const listed = found.length
          ? `${found.map(describeAgent).join("\n")}\n\nStart a session as one with ${SUBAGENT_TOOL} runs[].agent.`
          : `No agents. They are Markdown files in ${userAgentsDir()} or, in a trusted project, .pi/agents/.`;
        const text = problems.length
          ? `${listed}\n\nSkipped as invalid, tell the user:\n${problems.join("\n")}`
          : listed;
        const structuredAgents: JsonObject[] = found.map((agent) => {
          const entry: JsonObject = {
            name: agent.name,
            description: agent.description,
            scope: agent.scope,
          };
          if (agent.model !== undefined) entry.model = agent.model;
          if (agent.thinking !== undefined) entry.thinking = agent.thinking;
          if (agent.tools !== undefined) entry.tools = [...agent.tools];
          return entry;
        });
        const structuredContent: JsonObject = { agents: structuredAgents };
        if (problems.length > 0) structuredContent.diagnostics = [...problems];
        return { content: [{ type: "text", text }], details: { runs: [] }, structuredContent };
      }

      if (params.action === "list") {
        const { lines, structuredSessions, uniqueIds, allFailed } = listSessions(
          registry,
          params.sessions,
        );
        const text = lines.length ? lines.join("\n") : "No subagent sessions.";
        return sessionResult(
          text,
          { runs: [] },
          { sessions: structuredSessions },
          allFailed ? uniqueIds : [],
        );
      }

      return waitOrStop(
        registry,
        delivery,
        params.action,
        params.sessions,
        params.timeout,
        params.until,
        signal,
      );
    },

    renderCall(args, theme) {
      let text =
        theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", args.action ?? "...");
      if (args.action === "wait" && args.until) text += theme.fg("muted", ` [${args.until}]`);
      if (args.sessions?.length)
        text += theme.fg("muted", ` ${inlineText(args.sessions.join(", "))}`);
      if (args.message) text += `\n  ${theme.fg("dim", inlineText(preview(args.message, 120)))}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme, context): Component {
      const { runs, diagnostics } = result.details ?? {};
      if (!runs?.length) return textResult(result.content, theme);
      const card = renderRuns(runs, expanded, theme, context);
      if (!diagnostics?.length) return card;
      const container = new Container();
      container.addChild(card);
      container.addChild(
        new Text(theme.fg("warning", escapeControls(diagnostics.join("\n"))), 0, 0),
      );
      return container;
    },
  });
}
