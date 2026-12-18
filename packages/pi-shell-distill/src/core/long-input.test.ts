import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";

const INPUT_BYTES = 1024 * 1024;
const MATCH_TIMEOUT_MS = 5_000;

// A synchronous matcher can block Node's test timer, so bound the child process instead.
function checkLongInput(script: string): void {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    const inputBytes = ${INPUT_BYTES};
    ${script}
  `,
    ],
    {
      cwd: new URL(".", import.meta.url),
      encoding: "utf8",
      timeout: MATCH_TIMEOUT_MS,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

it("quickly rejects a 1 MiB malformed image trailer with repeated MIME-like text", () => {
  checkLongInput(String.raw`
    import { distillCodemodeOutput } from "./codemode-unwrap.ts";
    const prefix = "[Image saved to ";
    const nearMatch = " (image/png, ";
    const path = nearMatch.repeat(Math.ceil(inputBytes / nearMatch.length));
    const malformed = prefix + path.slice(0, inputBytes - prefix.length - 1) + "x";
    const raw = JSON.stringify({ text: "line one\nline two\nline three" }) + "\n" + malformed;
    assert.ok(distillCodemodeOutput(raw).text === raw, "the malformed trailer must stay verbatim");
  `);
});

it("quickly rejects 1 MiB of interior LF as a diff's trailing newline run", () => {
  checkLongInput(String.raw`
    import { foldLargeGitDiff } from "./stages/git-diff.ts";
    const preamble = "commit 123abc\n" + "\n".repeat(inputBytes) + "    Update banner";
    const patch = [
      "diff --git a/banner.txt b/banner.txt",
      "--- a/banner.txt",
      "+++ b/banner.txt",
      "@@ -1 +1 @@",
      "-Hello",
      "+Welcome",
    ].join("\n");
    const result = foldLargeGitDiff(preamble + "\n" + patch, 512);
    assert.ok(result.folded, "the oversized diff should fold");
    assert.ok(result.text.includes("banner.txt"), "the diff summary should still identify the changed file");
  `);
});

it("quickly rejects a 1 MiB non-passing pytest ID containing repeated double colons", () => {
  checkLongInput(String.raw`
    import { distillTestLines } from "./stages/test-runner.ts";
    const id = "x::".repeat(Math.ceil(inputBytes / 3)).slice(0, inputBytes);
    const line = id + " XPASSED";
    const result = distillTestLines([line], false);
    assert.equal(result.collapsed, 0);
    assert.ok(result.lines.length === 1 && result.lines[0] === line, "the non-matching line must stay verbatim");
  `);
});
