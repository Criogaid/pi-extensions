import type { Usage } from "@earendil-works/pi-ai";

/**
 * A run's usage: the fields of Pi's `Usage` it adds up, plus its turns and current context size. The
 * `reasoning` and `cacheWrite1h` breakdowns are not kept; Pi already counts them in `output` and `cacheWrite`.
 */
export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  contextTokens: number;
  turns: number;
}

export function emptyUsage(): UsageStats {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    contextTokens: 0,
    turns: 0,
  };
}

type IncomingUsage = Partial<Omit<Usage, "cost">> & { cost?: Partial<Usage["cost"]> };

// Pi forwards provider and extension usage without filling in missing fields.
export function addUsage(total: Usage, usage: IncomingUsage): void {
  total.input += usage.input || 0;
  total.output += usage.output || 0;
  total.cacheRead += usage.cacheRead || 0;
  total.cacheWrite += usage.cacheWrite || 0;
  total.totalTokens += usage.totalTokens || 0;
  total.cost.input += usage.cost?.input || 0;
  total.cost.output += usage.cost?.output || 0;
  total.cost.cacheRead += usage.cost?.cacheRead || 0;
  total.cost.cacheWrite += usage.cost?.cacheWrite || 0;
  total.cost.total += usage.cost?.total || 0;
}
