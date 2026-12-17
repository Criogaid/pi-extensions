import { setTimeout as delay } from "node:timers/promises";

export async function waitForState<T>(
  check: () => T | Promise<T>,
  { timeoutMs = 2000, description = "Waiting for state" } = {},
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastError: unknown;
  let expired = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(
        new Error(`${description} timed out after ${timeoutMs} ms`, {
          cause: lastError,
        }),
      );
    }, timeoutMs);
  });
  const poll = async () => {
    while (!expired) {
      try {
        return await check();
      } catch (error) {
        lastError = error;
      }
      if (!expired) await delay(10);
    }
    return timeout;
  };
  try {
    return await Promise.race([timeout, poll()]);
  } finally {
    clearTimeout(timer);
  }
}
