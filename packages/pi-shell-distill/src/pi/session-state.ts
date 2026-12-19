export interface ToolStat {
  calls: number;
  changedCalls: number;
  originalChars: number;
  distilledChars: number;
}

export interface DistillSessionStats {
  readonly byTool: Record<string, ToolStat>;
}

/** Per-extension bookkeeping that the hooks and the stats command share. */
export interface DistillState {
  // Inherit codemode membership at tool_execution_start so cancellation of a parent
  // codemode before a child bash completes never misclassifies the child as a direct call.
  // Track roots with file inspections so embedded shell text can unwrap without being folded.
  readonly codemodeRootByCallId: Map<string, string>;
  readonly codemodeFileInspectionRoots: Set<string>;
  // Track every raw backup path advertised in a distillation notice (including reused host `fullOutputPath`
  // files) so retrieving or grepping them never re-distills or creates a second spill.
  readonly advertisedBackupPaths: Set<string>;
  readonly stats: DistillSessionStats;
}

export function createDistillState(): DistillState {
  return {
    codemodeRootByCallId: new Map(),
    codemodeFileInspectionRoots: new Set(),
    advertisedBackupPaths: new Set(),
    stats: { byTool: {} },
  };
}

export function recordToolStat(
  stats: DistillSessionStats,
  toolName: string,
  result: {
    readonly originalChars: number;
    readonly finalChars: number;
    readonly changed: boolean;
  },
): void {
  const entry = stats.byTool[toolName] ?? {
    calls: 0,
    changedCalls: 0,
    originalChars: 0,
    distilledChars: 0,
  };
  entry.calls += 1;
  if (result.changed) entry.changedCalls += 1;
  entry.originalChars += result.originalChars;
  entry.distilledChars += result.finalChars;
  stats.byTool[toolName] = entry;
}
