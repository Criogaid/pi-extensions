function abortedBeforeStart(): Error {
  return new Error("Aborted before start.");
}

/** FIFO concurrency gate; a waiter whose signal aborts leaves the queue. */
export class Limiter {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortedBeforeStart());
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        this.running++;
        resolve(() => {
          this.running--;
          this.waiting.shift()?.();
        });
      };
      const onAbort = () => {
        const index = this.waiting.indexOf(grant);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(abortedBeforeStart());
      };
      if (this.running < this.max) return grant();
      this.waiting.push(grant);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
