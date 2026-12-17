/** The error Pi's built-in tools throw for a cancelled call. */
export function abortError(): Error {
  return new Error("Operation aborted");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}
