import assert from "node:assert/strict";
import { basename, resolve } from "node:path";
import { test } from "node:test";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import { resolveWorkspace } from "./workspace.ts";

test("Windows workspace probes preserve the loader cwd when the script host fails", {
  skip: process.platform !== "win32",
}, async (t) => {
  const cwd = resolve("workspace % 目录");
  const result = { stdout: cwd, stderr: "", code: 0, killed: false, truncated: false };
  const unavailable = { ...result, code: 1, stdout: "" };

  async function probe(...failures: ExecResult[]) {
    const commands: string[] = [];
    const actual = await resolveWorkspace({
      async exec(command) {
        commands.push(basename(command));
        return failures.shift() ?? result;
      },
    });
    assert.equal(actual, cwd);
    return commands;
  }

  for (const [name, failure] of Object.entries({
    "host unavailable": unavailable,
    "malformed escape": { ...result, stdout: "C%3A%5C%XY" },
    "relative path": { ...result, stdout: "workspace" },
  })) {
    await t.test(name, async () => {
      assert.deepEqual(await probe(failure), ["cscript.exe", "node.exe"]);
    });
  }

  await t.test("failed Node probe leaves PowerShell available", async () => {
    assert.deepEqual(await probe(unavailable, unavailable), [
      "cscript.exe",
      "node.exe",
      "powershell.exe",
    ]);
  });

  await t.test("host preloads must not run in the workspace", async (t) => {
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = "--require=./relative-preload.cjs";
    t.after(() => {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    });
    assert.deepEqual(await probe(unavailable), ["cscript.exe", "powershell.exe"]);
  });
});
