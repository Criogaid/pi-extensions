

const HIGH_SURROGATE_END_RE = /[\uD800-\uDBFF]$/;

/** The first `maxChars` UTF-16 code units of `text`, one fewer where the cut would split a surrogate pair. */
export function sliceHeadSafe(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars).replace(HIGH_SURROGATE_END_RE, "");
}

export function clampText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${sliceHeadSafe(text, maxChars - 1)}…`;
}

/**
 * Divide `total` characters among texts of the given lengths. Texts below the fair share keep their length and leave the
 * rest to the longer ones, which split it evenly. An unbounded text has length `Infinity`.
 */
export function splitBudget(lengths: readonly number[], total: number): number[] {
  const budgets = [...lengths];
  let unsettled = lengths.map((_, i) => i);
  let remaining = total;
  while (unsettled.length > 0) {
    const fair = Math.floor(remaining / unsettled.length);
    const small = unsettled.filter((i) => lengths[i] <= fair);
    if (small.length === 0) {
      const extra = remaining - fair * unsettled.length;
      unsettled.forEach((i, rank) => {
        budgets[i] = fair + (rank < extra ? 1 : 0);
      });
      break;
    }
    unsettled = unsettled.filter((i) => lengths[i] > fair);
    for (const i of small) remaining -= lengths[i];
  }
  return budgets;
}
