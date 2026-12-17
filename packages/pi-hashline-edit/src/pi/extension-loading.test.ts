import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import manifest from "../../package.json" with { type: "json" };
import workspace from "../../../../package.json" with { type: "json" };
import lock from "../../../../package-lock.json" with { type: "json" };
import { installedExtension } from "../testing/installation.testing.ts";
import { runTestProcess } from "../testing/process.testing.ts";

test("extension and Pi loader → one pinned Pi release and the host's TypeBox", () => {
  const host = lock.packages["node_modules/@earendil-works/pi-coding-agent"];
  for (const [name, version] of Object.entries(workspace.devDependencies)) {
    if (name.startsWith("@earendil-works/")) assert.equal(version, host.version, name);
  }
  assert.equal(manifest.dependencies["@earendil-works/pi-schema"], host.version);
  assert.equal(workspace.devDependencies.typebox, host.dependencies.typebox);
  assert.ok(manifest.peerDependencies.typebox);
});

test("extension installed without devDependencies → loads through Pi's virtual modules", async (t) => {
  const installation = await installedExtension(t);
  await runTestProcess(
    process.execPath,
    [fileURLToPath(new URL("./extension-loading.testing.ts", import.meta.url)), installation.entry],
    installation.root,
    installation.agentDir,
  );
});
