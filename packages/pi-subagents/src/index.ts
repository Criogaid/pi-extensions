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

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requirePiVersion } from "./generated/host-version.ts";
import { registerLifecycleHooks } from "./pi/hooks/lifecycle.ts";
import { renderResultCard } from "./pi/render/cards.ts";
import { RESULT_MESSAGE_TYPE } from "./pi/names.ts";
import type { SubagentDetails } from "./pi/report.ts";
import { createSubagentRuntime } from "./pi/runtime.ts";
import { registerSubagentControlTool } from "./pi/tools/subagent-control.ts";
import { registerSubagentTool } from "./pi/tools/subagent.ts";

export default function (pi: ExtensionAPI) {
  requirePiVersion("pi-subagents", "1.5.2");
  const runtime = createSubagentRuntime(pi);
  registerLifecycleHooks(pi, runtime);
  pi.registerMessageRenderer<SubagentDetails>(RESULT_MESSAGE_TYPE, (message, options, theme) =>
    message.details?.runs
      ? renderResultCard(message.details.runs, options.expanded, options.outputPad, theme, options)
      : undefined,
  );

  registerSubagentTool(pi, runtime);
  registerSubagentControlTool(pi, runtime);
}
