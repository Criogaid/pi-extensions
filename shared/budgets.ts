/**
 * Model-facing output budgets in UTF-8 bytes, scaled to the model's declared context window.
 * The window is a capacity hint, not a tokenizer or a count of the context still free.
 */

/** Pi's `DEFAULT_MAX_BYTES`: the budget when the model declares no usable context window. */
export const FALLBACK_OUTPUT_BYTES = 50 * 1024;

/** Capacity counted toward budgets stops here, at one byte per declared token. */
export const MAX_COUNTED_CONTEXT_KIB = 4096;
const MAX_COUNTED_CONTEXT_BYTES = MAX_COUNTED_CONTEXT_KIB * 1024;

/** One tool's share of the context window. */
export interface WindowShare {
  /** The budget is the counted capacity divided by this. */
  readonly divisor: number;
  /** Keeps the budget usable for a tiny declared window. */
  readonly minBytes: number;
  /** Used when the window is unknown or invalid. Defaults to `FALLBACK_OUTPUT_BYTES`. */
  readonly fallbackBytes?: number;
}

/** The counted capacity in bytes, or `undefined` when the window is unknown or invalid. */
export function countedContextBytes(contextWindow: number | undefined): number | undefined {
  if (contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  return Math.min(contextWindow, MAX_COUNTED_CONTEXT_BYTES);
}

/** The byte budget for one share of the context window. */
export function windowShareBytes(contextWindow: number | undefined, share: WindowShare): number {
  const capacity = countedContextBytes(contextWindow);
  if (capacity === undefined) return share.fallbackBytes ?? FALLBACK_OUTPUT_BYTES;
  return Math.max(share.minBytes, Math.floor(capacity / share.divisor));
}

/** The UTF-8 size of `text`. */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The leading entries whose compact JSON array fits `maxBytes`; whole entries are omitted, never cut. */
export function leadingEntriesWithin<T>(entries: readonly T[], maxBytes: number): T[] {
  const kept: T[] = [];
  let bytes = 1; // Brackets less the comma charged to the first entry.
  for (const entry of entries) {
    bytes += utf8Bytes(JSON.stringify(entry)) + 1;
    if (bytes > maxBytes) break;
    kept.push(entry);
  }
  return kept;
}

const MIB = 1024 * 1024;

/** Size wording for every model-facing limit: whole MiB as `256 MiB`, otherwise `195.3 KiB`. */
export function formatByteSize(bytes: number): string {
  return bytes % MIB === 0 ? `${bytes / MIB} MiB` : `${Number((bytes / 1024).toFixed(1))} KiB`;
}
