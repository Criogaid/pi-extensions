import { AsyncLocalStorage } from "node:async_hooks";
import { getCurrentTools, type Usage } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionToolContext,
  InlineExtension,
  SessionManager,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { SubagentError } from "./errors.ts";
import { SUBAGENT_TOOL } from "./names.ts";
import type { SessionSpec } from "./spec.ts";
import { emptyUsage } from "./usage.ts";

export type ParentCall = Pick<ExtensionToolContext, "tools" | "executeTool">;

export function installParentForwarding(
  pi: ExtensionAPI,
): (ctx: ExtensionToolContext, dispatchId: string) => ParentCall {
  type ForwardedCall = { dispatchId: string; usage?: Usage };
  // Pi can reuse nested call IDs once it records the dispatch's result.
  const forwarding = new AsyncLocalStorage<ForwardedCall>();
  pi.on("tool_result", (event) => {
    const scope = forwarding.getStore();
    if (!scope || event.parentToolCallId !== scope.dispatchId || !event.usage) return;
    // Forwarded usage belongs to the child run; the parent's recorder must not also count it.
    scope.usage = event.usage;
    return { usage: emptyUsage() };
  });

  return (ctx, dispatchId) => {
    const executeTool: ExtensionToolContext["executeTool"] = async (name, args, options) => {
      const scope: ForwardedCall = { dispatchId };
      const outcome = await forwarding.run(scope, () => ctx.executeTool(name, args, options));
      const { usage } = scope;
      return usage ? { ...outcome, result: { ...outcome.result, usage } } : outcome;
    };
    return {
      get tools() {
        return ctx.tools;
      },
      executeTool,
    };
  };
}

export function excludedExtensions(tools: readonly ToolInfo[]): string[] {
  const excluded = tools.filter((tool) => tool.name === SUBAGENT_TOOL || isMcpTool(tool.name));
  return [...new Set(excluded.map((tool) => tool.sourceInfo.path))];
}

const MCP_TOOL_PREFIX = "mcp__";
/** MCP resource tools: not named `mcp__*`, and they read from every server with resources. Pi's own list. */
const MCP_RESOURCE_TOOLS = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

export function isMcpTool(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.includes(name);
}

export function mcpReach(scopes: Iterable<readonly string[] | "all">): "all" | string[] {
  const scoped: string[] = [];
  for (const tools of scopes) {
    if (tools === "all") return "all";
    for (const entry of tools) {
      // Pi matches literal namespace substrings, so a wildcard can hide part of a server's namespace.
      if (entry.includes("*") || MCP_RESOURCE_TOOLS.includes(entry)) return "all";
      if (entry.startsWith(MCP_TOOL_PREFIX)) scoped.push(entry);
    }
  }
  return scoped;
}

const PARENT_TOOLS_EXTENSION = "pi-subagent-parent-tools";
/** The path Pi gives the extension that registers the parent's MCP tools in a subagent. */
const PARENT_TOOLS_PATH = `<inline:${PARENT_TOOLS_EXTENSION}>`;

/**
 * The parent's MCP tools that a subagent's scope allows, given to it as `direct` tools that run in the
 * parent through `ctx.executeTool()`: on the parent's MCP connections, through its hooks and permission
 * checks, and recorded on the result of the `subagent` call that started the run. The subagent starts no
 * MCP server. Adapted from pi-subagent-manager (src/orch/inherited-tools.ts, MIT).
 */
export class ParentTools {
  private execute: ParentCall["executeTool"];
  readonly extension: InlineExtension;
  readonly names: readonly string[];

  constructor(parent: ParentCall, spec: SessionSpec, manager: SessionManager) {
    this.execute = parent.executeTool;
    const declarations = selectParentTools(parent, spec, manager).map(
      ({ name, label, description, parameters, outputSchema }): ToolDefinition => ({
        name,
        label,
        description,
        parameters,
        outputSchema,
        execute: async (_toolCallId, args, signal, onUpdate) => {
          const outcome = await this.execute(name, args, { signal, onUpdate });
          return { ...outcome.result, isError: outcome.isError };
        },
      }),
    );
    this.names = declarations.map(({ name }) => name);
    this.extension = {
      name: PARENT_TOOLS_EXTENSION,
      hidden: true,
      factory: (pi) => {
        // Pi runs the final inline extension's resource hook after the other startup registrations.
        pi.on("resources_discover", () => {
          for (const tool of declarations) pi.registerTool(tool);
        });
      },
    };
  }

  rebind(execute: ParentCall["executeTool"]): void {
    this.execute = execute;
  }
}

function selectParentTools(parent: ParentCall, spec: SessionSpec, manager: SessionManager) {
  const allows = nameMatcher(spec.tools);
  const callable = parent.tools.filter(({ name }) => isMcpTool(name) && allows(name));
  const systemMessages = manager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
    );
  if (systemMessages.length === 0) return callable;

  const byName = new Map(callable.map((tool) => [tool.name, tool]));
  return getCurrentTools(systemMessages).flatMap(({ name }) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  });
}

/** Refuse a run whose MCP tools would not all run through the parent, as a subagent extension's own would. */
export function checkMcpTools(session: AgentSession, id: string): void {
  const foreign = session
    .getAllTools()
    .filter((tool) => isMcpTool(tool.name) && tool.sourceInfo.path !== PARENT_TOOLS_PATH);
  if (foreign.length === 0) return;
  const list = foreign.map((tool) => `${tool.name} (${tool.sourceInfo.path})`).join(", ");
  throw new SubagentError(
    "FOREIGN_MCP_TOOLS",
    `Subagent session ${id} cannot run: its extensions register MCP tools that would bypass the parent: ${list}.`,
  );
}

/** Whether tool names or `*` patterns allow a tool, matching like Pi's `--tools`. */
function nameMatcher(entries: readonly string[]): (name: string) => boolean {
  const patterns = entries.map(toolPatternRegExp);
  return (name) => patterns.some((pattern) => pattern.test(name));
}

/** `*` matches any characters, as in Pi's `--tools`, which does not export its matcher. */
function toolPatternRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}
