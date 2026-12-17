import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { registerCodeMap } from "./index.ts";

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-code-map-batch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  type Execute = Parameters<ExtensionAPI["registerTool"]>[0]["execute"];
  const tools = new Map<string, Execute>();
  const pi: Pick<ExtensionAPI, "registerTool" | "on"> = {
    registerTool(tool) {
      // Each test call supplies the argument shape registered for that tool name.
      tools.set(tool.name, tool.execute as Execute);
    },
    on() {
      return () => {};
    },
  };
  // The adapter only uses the registration method and the working directory from the execution context.
  registerCodeMap(pi as ExtensionAPI);
  const ctx = { cwd } as ExtensionToolContext;
  return {
    write: (path: string, source: string) => writeFileSync(join(cwd, path), source),
    async run(name: "outline" | "read_slice", params: Record<string, unknown>) {
      const execute = tools.get(name);
      assert.ok(execute);
      const result = await execute(name, params, undefined, undefined, ctx);
      const block = result.content[0];
      assert.equal(block.type, "text");
      return { ...result, text: block.text };
    },
  };
}

it("shares the outline budget across files and preserves the complete small outline", async (t) => {
  const { write, run } = setup(t);
  for (const name of ["left", "right"]) {
    const declarations = Array.from({ length: 500 }, (_, i) => `function ${name}Item${i}() {}`);
    write(`${name}.ts`, [...declarations, `function ${name}Tail() {}`].join("\n"));
  }
  write("small.ts", "function smallMarker() {}\n");

  const left = await run("outline", { paths: ["left.ts"] });
  const right = await run("outline", { paths: ["right.ts"] });
  assert.match(left.text, /leftTail/);
  assert.match(right.text, /rightTail/);
  assert.ok(left.text.length + right.text.length > 24_000);

  const small = await run("outline", { paths: ["small.ts"] });
  const batch = await run("outline", { paths: ["left.ts", "small.ts", "right.ts"] });
  assert.equal(batch.isError, false);
  assert.ok(batch.text.length <= 24_000);
  assert.match(batch.text, /leftItem0[\s\S]+smallMarker[\s\S]+rightItem0/);
  assert.ok(batch.text.includes(small.text));
  assert.doesNotMatch(batch.text, /leftTail|rightTail/);
});

it("keeps the preceding outline row when a following row exactly fills its batch budget", async (t) => {
  const { write, run } = setup(t);
  const path = "boundary.md";
  // Line eight exactly fills the first block's 1,199-character budget.
  write(path, [
    ...Array.from({ length: 6 }, (_, i) => `# ${`Heading${i}`.padEnd(158, "x")}`),
    `# ${"KeepThisHeading".padEnd(87, "x")}`,
    `# ${"BoundaryHeading".padEnd(55, "x")}`,
    ...Array.from({ length: 9 }, (_, i) => `# Omitted${i}`),
  ].join("\n"));

  const batch = await run("outline", { paths: Array.from({ length: 20 }, () => path) });
  assert.equal(batch.isError, false);
  const first = batch.text.split("\n\n")[0];
  assert.match(first, /\[L7\] # KeepThisHeading/);
  assert.match(first, /\[\.\.\. \+10 omitted\]$/);
});

it("returns outline results alongside missing-file errors in request order", async (t) => {
  const { write, run } = setup(t);
  write("good.ts", "function goodMarker() {}\n");

  const batch = await run("outline", { paths: ["missing.ts", "good.ts"] });
  assert.equal(batch.isError, false);
  assert.partialDeepStrictEqual(batch.details, { files: 2, succeeded: 1 });
  assert.match(batch.text, /^missing\.ts: [^\n]+\n\ngood\.ts[^\n]*\n[\s\S]+goodMarker/);
  assert.deepEqual(batch.structuredContent, { text: batch.text, files: 2, succeeded: 1 });

  const failed = await run("outline", { paths: ["missing.ts"] });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent, undefined);
});

it("shares the slice budget across files and preserves the complete small slice", async (t) => {
  const { write, run } = setup(t);
  for (const name of ["left", "right"]) {
    const lines = Array.from({ length: 200 }, (_, i) => `${name}Line${i} ${"x".repeat(90)}`);
    write(`${name}.txt`, [...lines, `${name}Tail`].join("\n"));
  }
  write("small.txt", "smallMarker\n");

  const left = await run("read_slice", { files: [{ path: "left.txt" }] });
  const right = await run("read_slice", { files: [{ path: "right.txt" }] });
  assert.match(left.text, /leftTail/);
  assert.match(right.text, /rightTail/);
  assert.ok(left.text.length + right.text.length > 32_000);

  const small = await run("read_slice", { files: [{ path: "small.txt" }] });
  const batch = await run("read_slice", { files: ["left.txt", "small.txt", "right.txt"].map((path) => ({ path })) });
  assert.equal(batch.isError, false);
  assert.partialDeepStrictEqual(batch.details, { files: 3, succeeded: 3, slices: 3, truncated: true });
  assert.ok(batch.text.length <= 32_000);
  assert.match(batch.text, /leftLine0[\s\S]+smallMarker[\s\S]+rightLine0/);
  assert.ok(batch.text.includes(small.text));
  assert.doesNotMatch(batch.text, /leftTail|rightTail/);
  const leftLines = [...batch.text.matchAll(/^leftLine\d+ /gm)].length;
  const rightLines = [...batch.text.matchAll(/^rightLine\d+ /gm)].length;
  assert.ok(leftLines > 0 && leftLines < 201);
  assert.ok(rightLines > 0 && rightLines < 201);
  assert.deepEqual(batch.structuredContent, {
    text: batch.text,
    files: [
      {
        ok: true, path: "left.txt", totalLines: 201, shownRanges: [{ start: 1, end: leftLines }],
        missingSymbols: [], truncated: true,
      },
      {
        ok: true, path: "small.txt", totalLines: 1, shownRanges: [{ start: 1, end: 1 }],
        missingSymbols: [], truncated: false,
      },
      {
        ok: true, path: "right.txt", totalLines: 201, shownRanges: [{ start: 1, end: rightLines }],
        missingSymbols: [], truncated: true,
      },
    ],
    slices: 3,
    truncated: true,
  });
});

it("returns readable slices alongside their missing-file errors in request order", async (t) => {
  const { write, run } = setup(t);
  write("good.txt", "goodMarker\n");

  const batch = await run("read_slice", { files: [{ path: "good.txt" }, { path: "missing.txt" }] });
  assert.equal(batch.isError, false);
  assert.partialDeepStrictEqual(batch.details, { files: 2, succeeded: 1, slices: 1, truncated: false });
  assert.match(batch.text, /^good\.txt[\s\S]+goodMarker\n\nmissing\.txt: File not found: missing\.txt$/);
  assert.deepEqual(batch.structuredContent, {
    text: batch.text,
    files: [
      {
        ok: true, path: "good.txt", totalLines: 1, shownRanges: [{ start: 1, end: 1 }],
        missingSymbols: [], truncated: false,
      },
      { ok: false, path: "missing.txt", error: batch.text.split("\n\n")[1] },
    ],
    slices: 1,
    truncated: false,
  });

  const failed = await run("read_slice", { files: [{ path: "missing.txt" }] });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent, undefined);
});

it("reports an oversized source preview as a returned line in a single-file call", async (t) => {
  const { write, run } = setup(t);
  write("long.txt", "😀".repeat(20_000));
  const result = await run("read_slice", { path: "long.txt", ranges: [{ start: 1, end: 1 }], anchors: true });
  assert.match(result.text, /^1#[0-9A-HJKMNP-TV-Z]+§😀.+…$/mu);
  assert.deepEqual(result.structuredContent, {
    text: result.text,
    files: [{
      ok: true, path: "long.txt", totalLines: 1, shownRanges: [{ start: 1, end: 1 }],
      missingSymbols: [], truncated: true,
    }],
    slices: 1,
    truncated: true,
  });
});
