import assert from "node:assert/strict";
import { utf8Bytes } from "../core/text.ts";
import { it } from "node:test";
import { checkError, record, setup } from "./tool-fixture.testing.ts";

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
  assert.ok(utf8Bytes(left.text) + utf8Bytes(right.text) > 24_000);

  const small = await run("outline", { paths: ["small.ts"] });
  const batch = await run("outline", { paths: ["left.ts", "small.ts", "right.ts"] });
  assert.equal(batch.isError, false);
  assert.ok(utf8Bytes(batch.text) <= 24_000);
  assert.match(batch.text, /leftItem0[\s\S]+smallMarker[\s\S]+rightItem0/);
  assert.ok(batch.text.includes(small.text));
  assert.doesNotMatch(batch.text, /leftTail|rightTail/);
  record(batch.data);
  assert.ok(Array.isArray(batch.data.results));
  assert.deepEqual(
    batch.data.results.map((file) => file.path),
    ["left.ts", "small.ts", "right.ts"],
  );
  for (const [i, file] of batch.data.results.entries()) {
    const total = i === 1 ? 1 : 501;
    const omitted = total - file.symbols.length;
    assert.ok(file.symbols.length > 0 && omitted >= 0);
    assert.equal(file.omittedSymbols, omitted || undefined);
    assert.equal(file.truncated, omitted ? true : undefined);
  }
  assert.deepEqual(batch.data.results[1], {
    path: "small.ts",
    symbols: [["smallMarker", 1, 1, "function", "function smallMarker()"]],
  });
});

it("keeps the preceding outline row when a following row exactly fills its batch budget", async (t) => {
  const { write, run } = setup(t);
  const path = "boundary.md";
  // Line eight exactly fills the first block's 1,199-byte budget.
  write(
    path,
    [
      ...Array.from({ length: 6 }, (_, i) => `# ${`Heading${i}`.padEnd(158, "x")}`),
      `# ${"KeepThisHeading".padEnd(77, "x")}`,
      `# ${"BoundaryHeading".padEnd(64, "x")}`,
      ...Array.from({ length: 9 }, (_, i) => `# Omitted${i}`),
    ].join("\n"),
  );

  const batch = await run("outline", { paths: Array.from({ length: 20 }, () => path) });
  assert.equal(batch.isError, false);
  const first = batch.text.split("\n\n")[0];
  assert.match(first, /\[L7\] # KeepThisHeading/);
  assert.match(first, /\[\.\.\. 10 symbols omitted by 1199-byte budget; pass filter to narrow\]$/);
});

it("returns outline results alongside missing-file errors in request order", async (t) => {
  const { write, run } = setup(t);
  write("good.ts", "function goodMarker() {}\n");

  const batch = await run("outline", { paths: ["missing.ts", "good.ts"] });
  assert.equal(batch.isError, false);
  assert.partialDeepStrictEqual(batch.details, { files: 2, succeeded: 1 });
  assert.match(batch.text, /^missing\.ts: [^\n]+\n\ngood\.ts[^\n]*\n[\s\S]+goodMarker/);
  record(batch.data);
  assert.ok(Array.isArray(batch.data.results));
  const [missing, good] = batch.data.results;
  checkError(missing, "PATH_NOT_FOUND");
  assert.equal(missing.path, "missing.ts");
  assert.deepEqual(good, {
    path: "good.ts",
    symbols: [["goodMarker", 1, 1, "function", "function goodMarker()"]],
  });
  assert.deepEqual(batch.data, { results: [missing, good] });

  const failed = await run("outline", { paths: ["missing.ts"] });
  assert.equal(failed.isError, true);
  checkError(failed.data, "PATH_NOT_FOUND");
});

it("shares the slice budget across files and preserves the complete small slice", async (t) => {
  const { write, run } = setup(t);
  const largeFile = (name: string) => {
    const lines = Array.from({ length: 200 }, (_, i) => `${name}Line${i} ${"x".repeat(90)}`);
    return [...lines, `${name}Tail`].join("\n");
  };
  for (const name of ["left", "right"]) write(`${name}.txt`, largeFile(name));
  write("small.txt", "smallMarker\n");

  const left = await run("read_slice", { files: [{ path: "left.txt" }] });
  const right = await run("read_slice", { files: [{ path: "right.txt" }] });
  assert.match(left.text, /leftTail/);
  assert.match(right.text, /rightTail/);
  assert.ok(utf8Bytes(left.text) + utf8Bytes(right.text) > 32_000);

  const small = await run("read_slice", { files: [{ path: "small.txt" }] });
  const batch = await run("read_slice", {
    files: ["left.txt", "small.txt", "right.txt"].map((path) => ({ path })),
  });
  assert.equal(batch.isError, false);
  assert.partialDeepStrictEqual(batch.details, {
    files: 3,
    succeeded: 3,
    slices: 3,
    truncated: true,
  });
  assert.ok(utf8Bytes(batch.text) <= 32_000);
  assert.match(batch.text, /leftLine0[\s\S]+smallMarker[\s\S]+rightLine0/);
  assert.ok(batch.text.includes(small.text));
  assert.doesNotMatch(batch.text, /leftTail|rightTail/);
  const leftLines = [...batch.text.matchAll(/^leftLine\d+ /gm)].length;
  const rightLines = [...batch.text.matchAll(/^rightLine\d+ /gm)].length;
  assert.ok(leftLines > 0 && leftLines < 201);
  assert.ok(rightLines > 0 && rightLines < 201);
  const blocks = batch.text.split(/\n\n(?=small\.txt|right\.txt)/);
  for (const [block, shown] of [
    [blocks[0], leftLines],
    [blocks[2], rightLines],
  ] as const) {
    assert.match(block, new RegExp(`remaining[^\\n]*?(?<!\\d)${shown + 1}\\b[^\\n]*?201\\b`, "i"));
  }
  // Each script result keeps its full per-file budget even though the model shares one budget.
  assert.deepEqual(batch.data, {
    files: [
      { path: "left.txt", slices: [{ start: 1, text: largeFile("left") }] },
      { path: "small.txt", slices: [{ start: 1, text: "smallMarker" }] },
      { path: "right.txt", slices: [{ start: 1, text: largeFile("right") }] },
    ],
  });
});

it("returns readable slices alongside their missing-file errors in request order", async (t) => {
  const { write, run } = setup(t);
  write("good.txt", "goodMarker\n");

  const batch = await run("read_slice", { files: [{ path: "good.txt" }, { path: "missing.txt" }] });
  assert.equal(batch.isError, false);
  assert.partialDeepStrictEqual(batch.details, {
    files: 2,
    succeeded: 1,
    slices: 1,
    truncated: false,
  });
  assert.match(
    batch.text,
    /^good\.txt[\s\S]+goodMarker\n\nmissing\.txt: PATH_NOT_FOUND: File not found: missing\.txt$/,
  );
  record(batch.data);
  assert.ok(Array.isArray(batch.data.files));
  const missing = batch.data.files[1];
  checkError(missing, "PATH_NOT_FOUND");
  assert.equal(missing.path, "missing.txt");
  assert.deepEqual(batch.data, {
    files: [{ path: "good.txt", slices: [{ start: 1, text: "goodMarker" }] }, missing],
  });

  const failed = await run("read_slice", { files: [{ path: "missing.txt" }] });
  assert.equal(failed.isError, true);
  checkError(failed.data, "PATH_NOT_FOUND");
});

it("keeps a preview out of editable slices and stops retries on an oversized first line", async (t) => {
  const { write, run } = setup(t);
  write("long.txt", "😀".repeat(20_000));
  const result = await run("read_slice", {
    path: "long.txt",
    ranges: [{ start: 1, end: 1 }],
    anchors: true,
  });
  assert.ok(utf8Bytes(result.text) <= 32_000 && result.text.isWellFormed());
  assert.match(result.text, /^[^#\n]*1[^#\n]*😀.+…/mu);
  assert.doesNotMatch(result.text, /1#[0-9A-Z]+/);
  assert.match(result.text, /remaining[^\n]*1/i);
  assert.match(result.text, /lineTooLong|too long|exceed|cannot fit/i);
  assert.deepEqual(result.data, {
    files: [
      {
        path: "long.txt",
        slices: [],
        truncated: true,
        lineTooLong: true,
        remaining: [{ start: 1, end: 1 }],
      },
    ],
  });
});

for (const name of ["outline", "read_slice"] as const) {
  it(name + " retains ordered item errors when the entire batch fails", async (t) => {
    const { run } = setup(t);
    const paths = ["z.ts", "a.ts"];
    const result = await run(
      name,
      name === "outline" ? { paths } : { files: paths.map((path) => ({ path })) },
    );
    assert.equal(result.isError, true);
    assert.match(result.text, /failed|failure|no .*succeeded/i);
    assert.match(result.text, /z\.ts[\s\S]+a\.ts/);
    checkError(result.data, "BATCH_FAILED");
    record(result.data);
    const items = result.data[name === "outline" ? "results" : "files"];
    assert.ok(Array.isArray(items));
    assert.deepEqual(
      items.map((item) => item.path),
      paths,
    );
    for (const item of items) checkError(item, "PATH_NOT_FOUND");
  });
}
