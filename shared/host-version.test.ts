import assert from "node:assert/strict";
import test from "node:test";
import { requirePiVersion } from "./host-version.ts";

const plugin = "pi-example";
const minimum = "1.5.2";

for (const version of ["1.5.2", "1.5.3", "1.6.0", "2.0.0", "1.10.0", "1.5.2-beta.1", "dev"]) {
  test(`accepts Pi ${version} with minimum ${minimum}`, () => {
    assert.doesNotThrow(() => requirePiVersion(plugin, minimum, version));
  });
}

for (const version of ["0.99.99", "1.4.99", "1.5.1", "1.5.1-beta.1"]) {
  test(`rejects Pi ${version} with minimum ${minimum}`, () => {
    assert.throws(() => requirePiVersion(plugin, minimum, version), {
      message: `${plugin} requires Pi ${minimum} or later; this is Pi ${version}.`,
    });
  });
}
