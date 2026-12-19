import { codeMapBudgets } from "../pi/budgets.ts";
import { type LocateOptions, locateSymbols } from "./locate.ts";
import { planSlices, renderPlan, type SliceRequest } from "./slice.ts";

export const { locateBytes: LOCATE_BYTES, sliceBytes: SLICE_BYTES } = codeMapBudgets(undefined);

export type TestLocateOptions = Omit<LocateOptions, "maxBytes" | "readSliceBytes"> &
  Partial<Pick<LocateOptions, "maxBytes" | "readSliceBytes">>;

export function locateForTest(options: TestLocateOptions) {
  return locateSymbols({ maxBytes: LOCATE_BYTES, readSliceBytes: SLICE_BYTES, ...options });
}

export async function sliceForTest(
  path: string,
  { maxBytes = Infinity, ...request }: SliceRequest & { readonly maxBytes?: number },
) {
  const plan = await planSlices(path, request);
  return { plan, ...renderPlan(plan, maxBytes, SLICE_BYTES) };
}
