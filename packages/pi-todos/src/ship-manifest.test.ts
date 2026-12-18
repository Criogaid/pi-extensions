import "./setup.testing.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyShipManifest } from "./manifest.testing.ts";

describe("publish manifest", () => {
  it("ships every production module without stale manifest paths", () => {
    const { missing, stale } = verifyShipManifest(new URL("../package.json", import.meta.url).href);
    assert.deepEqual(
      { missing, stale },
      {
        missing: [],
        stale: [],
      },
    );
  });
});
