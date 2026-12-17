/** Inclusive 1-based source lines. */
export interface SourceRange {
  readonly start: number;
  readonly end: number;
}

/** A symbol's full source span, whatever part of it was returned. */
export interface SymbolSpan extends SourceRange {
  readonly name: string;
}

export function symbolKey({ name, start, end }: SymbolSpan): string {
  return `${start}-${end}:${name}`;
}

export interface PlannedSlice extends SourceRange {
  readonly label?: string;
  /** Symbols that overlap this slice. Empty for a plain range. */
  readonly symbols: readonly SymbolSpan[];
}

/** The lines `[start, end]` of a planned slice that fit the page. */
export interface DeliveredSlice extends SourceRange {
  readonly symbols: readonly SymbolSpan[];
}

/** Complete lines of a plan up to a cut, and everything after it. Both groups stay in line order. */
export interface SlicePage {
  readonly primary: readonly DeliveredSlice[];
  readonly dependencies: readonly DeliveredSlice[];
  readonly remaining: readonly SourceRange[];
  readonly remainingDependencies: readonly SourceRange[];
  /** Symbols of slices without any delivered line, so that a later read by range keeps their spans. */
  readonly pendingSymbols: readonly SymbolSpan[];
  /** The page is empty because its first line alone exceeds the budget. */
  readonly lineTooLong: boolean;
}

/**
 * The last line of `[start, end]` that fits in `budget`, charging `joinChars(line - 1)` only at
 * internal joins (`line > start`), or `start - 1` when `start` alone exceeds `budget`.
 */
export function fitLines(
  { start, end }: SourceRange,
  lineChars: (line: number) => number,
  budget: number,
  joinChars: (prevLine: number) => number = () => 1,
): { readonly last: number; readonly used: number } {
  let used = 0;
  for (let line = start; line <= end; line++) {
    const chars = (line > start ? joinChars(line - 1) : 0) + lineChars(line);
    if (used + chars > budget) return { last: line - 1, used };
    used += chars;
  }
  return { last: end, used };
}

export function pageSlices(
  primary: readonly PlannedSlice[],
  dependencies: readonly PlannedSlice[],
  lineChars: (line: number) => number,
  maxChars: number,
  joinChars: (prevLine: number) => number = () => 1,
): SlicePage {
  let budget = maxChars;
  let isCut = false;
  let deliveredCount = 0;
  const pendingSymbols = new Map<string, SymbolSpan>();

  const page = (slices: readonly PlannedSlice[]) => {
    const delivered: DeliveredSlice[] = [];
    const remaining: SourceRange[] = [];
    for (const { start, end, symbols } of slices) {
      const sliceGap = deliveredCount > 0 ? 1 : 0;
      const { last, used } = isCut
        ? { last: start - 1, used: 0 }
        : fitLines({ start, end }, lineChars, budget - sliceGap, joinChars);
      if (last >= start) {
        budget -= sliceGap + used;
        delivered.push({ start, end: last, symbols });
        deliveredCount++;
      } else {
        for (const symbol of symbols) pendingSymbols.set(symbolKey(symbol), symbol);
      }
      if (last < end) {
        isCut = true;
        remaining.push({ start: last + 1, end });
      }
    }
    return { delivered, remaining };
  };

  const main = page(primary);
  const extra = page(dependencies);
  // Requested lines can split a dependency, so its other part may already name the symbol.
  for (const { symbols } of [...main.delivered, ...extra.delivered]) {
    for (const symbol of symbols) pendingSymbols.delete(symbolKey(symbol));
  }
  return {
    primary: main.delivered,
    dependencies: extra.delivered,
    remaining: main.remaining,
    remainingDependencies: extra.remaining,
    pendingSymbols: [...pendingSymbols.values()],
    lineTooLong: isCut && deliveredCount === 0,
  };
}
