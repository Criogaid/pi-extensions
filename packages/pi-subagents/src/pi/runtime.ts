import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Delivery } from "./delivery.ts";
import { excludedExtensions, installParentForwarding } from "./mcp.ts";
import { RESULT_MESSAGE_TYPE, SESSION_ENTRY_TYPE } from "./names.ts";
import { report, type SubagentDetails, snapshot } from "./report.ts";
import type { RunRecord } from "./run.ts";
import { SubagentRegistry } from "./runner.ts";
import type { Host } from "./session.ts";
import type { SessionSpec } from "./spec.ts";
import { StatusDisplay } from "./render/status.ts";

/** The objects the hooks and tools of one extension instance share. */
export interface SubagentRuntime {
  readonly delivery: Delivery;
  readonly registry: SubagentRegistry;
  readonly status: StatusDisplay;
  /** The latest context a session event or turn gave this extension; tools read it outside a call. */
  context: ExtensionContext | undefined;
  hostOf(ctx: ExtensionToolContext, toolCallId: string): Host;
  resultMessage(runs: RunRecord[]): {
    customType: string;
    content: string;
    display: boolean;
    details: SubagentDetails;
  };
}

export function createSubagentRuntime(pi: ExtensionAPI): SubagentRuntime {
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

  return {
    delivery,
    registry,
    status,
    context: undefined,
    hostOf,
    resultMessage,
  };
}
