/**
 * Output budgets in UTF-8 bytes, scaled to the active model's declared context window.
 * An unknown window keeps the fixed budgets Code Map used before scaling.
 */
import { windowShareBytes } from "../generated/budgets.ts";

/** Keeps notices and one useful row within a tiny declared window. */
const MIN_BUDGET_BYTES = 4096;

export interface CodeMapBudgets {
  /** One outline call, shared by its paths; also each path's script records. */
  readonly outlineBytes: number;
  /** One read_slice call, shared by its files; also each file's script rows. */
  readonly sliceBytes: number;
  /** One locate call: its index and inline bodies; also each part of its script result. */
  readonly locateBytes: number;
}

/**
 * read_slice reads chosen code like Hashline's read, a quarter of the counted window. outline
 * and locate probe code whose size the caller cannot predict, like Hashline's grep, an eighth.
 */
export function codeMapBudgets(contextWindow: number | undefined): CodeMapBudgets {
  const share = (divisor: number, fallbackBytes: number) =>
    windowShareBytes(contextWindow, { divisor, minBytes: MIN_BUDGET_BYTES, fallbackBytes });
  return {
    outlineBytes: share(8, 24_000),
    sliceBytes: share(4, 32_000),
    locateBytes: share(8, 24_000),
  };
}
