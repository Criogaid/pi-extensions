import assert from "node:assert/strict";

export function deferred() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  assert.ok(resolve);
  return { promise, resolve };
}
