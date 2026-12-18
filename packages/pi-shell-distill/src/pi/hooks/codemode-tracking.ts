import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DistillState } from "../session-state.ts";

/** Tracks which tool calls run inside a top-level codemode call. */
export function registerCodemodeTracking(pi: ExtensionAPI, state: DistillState): void {
  pi.on("tool_execution_start", (event) => {
    if (event.toolName === "codemode") {
      const rootId =
        event.parentToolCallId !== undefined
          ? (state.codemodeRootByCallId.get(event.parentToolCallId) ?? event.toolCallId)
          : event.toolCallId;
      state.codemodeRootByCallId.set(event.toolCallId, rootId);
    } else if (event.parentToolCallId !== undefined) {
      const rootId = state.codemodeRootByCallId.get(event.parentToolCallId);
      if (rootId !== undefined) {
        state.codemodeRootByCallId.set(event.toolCallId, rootId);
      }
    }
  });

  pi.on("tool_execution_end", (event) => {
    state.codemodeRootByCallId.delete(event.toolCallId);
    state.codemodeFileInspectionRoots.delete(event.toolCallId);
  });
}
