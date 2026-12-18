import "../../setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import * as overlayModule from "./overlay.ts";
import { isStaleOverlayModuleError, makeOverlayLoader } from "./overlay-loader.ts";

describe("overlay loader", () => {
  it("shares concurrent imports and reuses the successful module", async () => {
    let resolve!: (module: typeof overlayModule) => void;
    const importer = mock.fn(
      () =>
        new Promise<typeof overlayModule>((accept) => {
          resolve = accept;
        }),
    );
    const load = makeOverlayLoader(importer);
    const first = load();
    const second = load();
    resolve(overlayModule);
    assert.equal(await first, overlayModule);
    assert.equal(await second, overlayModule);
    assert.equal(await load(), overlayModule);
    assert.equal(importer.mock.callCount(), 1);
  });

  it("lets all callers retry after a shared transient rejection", async () => {
    let reject!: (error: Error) => void;
    const importer = mock.fn(async () => overlayModule);
    importer.mock.mockImplementationOnce(
      () =>
        new Promise<typeof overlayModule>((_resolve, fail) => {
          reject = fail;
        }),
    );
    const load = makeOverlayLoader(importer);
    const failed = Promise.allSettled([load(), load()]);
    reject(new Error("transient import failure"));
    assert.deepEqual(
      (await failed).map((result) => result.status),
      ["rejected", "rejected"],
    );
    assert.deepEqual(await Promise.all([load(), load()]), [overlayModule, overlayModule]);
    assert.equal(importer.mock.callCount(), 2);
  });

  it("latches an invalid cached namespace and reports restart guidance", async () => {
    // Simulate jiti resolving a namespace that violates the TypeScript import contract.
    const importer = mock.fn(
      async () => ({ TodoOverlay: undefined }) as unknown as typeof overlayModule,
    );
    const load = makeOverlayLoader(importer);
    const first = await load().catch((error: unknown) => error);
    assert.equal(isStaleOverlayModuleError(first), true);
    await assert.rejects(load(), /restart Pi/);
    assert.equal(importer.mock.callCount(), 1);
    assert.equal(isStaleOverlayModuleError(new Error("network failure")), false);
  });
});
