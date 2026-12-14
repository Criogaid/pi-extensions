import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { installedExtension } from "../testing/installation.testing.ts";
import { runTestProcess } from "../testing/process.testing.ts";

for (const source of ["source", "packed"] as const) {
  test(`${source} installation without devDependencies → real Pi workflow and argument diagnostics`, async (t) => {
    const installation = await installedExtension(t, source);
    if (source === "packed") {
      await access(join(installation.packageDir, "THIRD_PARTY_NOTICES.md"));
      await access(join(installation.packageDir, "src", "pi", "workspace-cwd.js"));
      for (const name of ["diff", "regexpp", "pi-schema-typebox"]) {
        await access(join(installation.packageDir, "dist", "licenses", `${name}.txt`));
      }
    }
    await runTestProcess(
      process.execPath,
      [
        fileURLToPath(new URL("./npm-package.testing.ts", import.meta.url)),
        installation.entry,
        source,
      ],
      installation.root,
      installation.agentDir,
    );
    await t.test("both regex workers start with only installed dependencies", async () => {
      await runTestProcess(
        process.execPath,
        [
          fileURLToPath(new URL("./replace-package.testing.ts", import.meta.url)),
          join(installation.packageDir, source === "packed" ? "dist" : "src/pi"),
        ],
        installation.root,
        installation.agentDir,
      );
    });
  });
}
