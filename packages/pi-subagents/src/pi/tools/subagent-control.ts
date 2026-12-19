import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentDefinition, discoverAgents, userAgentsDir } from "../agents.ts";
import { errorToolResult, SubagentError } from "../errors.ts";
import { CONTROL_TOOL, SUBAGENT_TOOL } from "../names.ts";
import { ControlOutputSchema } from "../output.ts";
import { escapeControls } from "../../generated/terminal-text.ts";
import { inlineText, renderRuns } from "../render/cards.ts";
import {
  listSessions,
  PEEK_ACTIVITY_COUNT,
  peekSections,
  type SubagentDetails,
  snapshot,
} from "../report.ts";
import { oneLine, preview } from "../../core/text.ts";
import { stringEnum } from "../spec.ts";
import { waitOrStop } from "../waiting.ts";

import type { SubagentRuntime } from "../runtime.ts";
import { sessionResult, textResult } from "../tool-results.ts";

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

function describeAgent(agent: AgentDefinition): string {
  const facts = [
    agent.model,
    agent.thinking,
    agent.tools ? `tools: ${agent.tools.join(", ")}` : "default tools",
  ].filter(Boolean);
  return `- ${agent.name} (${agent.scope}): ${agent.description} [${facts.join("; ")}]`;
}

export function registerSubagentControlTool(pi: ExtensionAPI, runtime: SubagentRuntime): void {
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
        const ids =
          params.sessions ?? runtime.registry.activeRuns().map((active) => active.run.session);
        if (ids.length === 0) {
          return {
            content: [{ type: "text", text: "No running subagents." }],
            details: { runs: [] },
            structuredContent: { runs: [] },
          };
        }
        const { sections, runs, diagnostics, structuredRuns, uniqueIds, allFailed } = peekSections(
          runtime.registry,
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
        const ids =
          params.sessions ?? runtime.registry.activeRuns().map((active) => active.run.session);
        if (ids.length === 0) {
          return errorToolResult("NO_RUNNING_SUBAGENTS", "No running subagents.", { runs: [] });
        }
        try {
          const { steered, skipped, failures } = await runtime.registry.steer(ids, params.message);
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
          runtime.registry,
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
        runtime.registry,
        runtime.delivery,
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
