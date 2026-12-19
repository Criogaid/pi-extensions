import assert from "node:assert/strict";
import { it } from "node:test";
import { utf8Bytes } from "../core/text.ts";
import { record, setup } from "./tool-fixture.testing.ts";

const SMALL_WINDOW = 16_000;
const SMALL_BUDGET = 4096;

function recordBytes(records: readonly unknown[]): number {
  return records.reduce<number>((sum, row) => sum + utf8Bytes(JSON.stringify(row)) + 1, 0);
}

it("scales the shared slice text and each file's script page using the active model window", async (t) => {
  const { ctx, write, run } = setup(t);
  const paths = ["left.txt", "right.txt"];
  const lines = Array.from({ length: 80 }, (_, i) => `${i + 1} ${"中文".repeat(20)}`);
  for (const path of paths) write(path, lines.join("\n"));
  const params = { files: paths.map((path) => ({ path })) };
  const fallback = await run("read_slice", params);
  assert.ok(utf8Bytes(fallback.text) > SMALL_BUDGET && utf8Bytes(fallback.text) <= 32_000);
  assert.deepEqual(fallback.data, {
    files: paths.map((path) => ({ path, slices: [{ start: 1, text: lines.join("\n") }] })),
  });

  Object.assign(ctx, { model: { contextWindow: SMALL_WINDOW } });
  const small = await run("read_slice", params);
  assert.equal(small.isError, false);
  assert.ok(utf8Bytes(small.text) <= SMALL_BUDGET);
  record(small.data);
  assert.ok(Array.isArray(small.data.files));
  assert.equal(small.data.files.length, paths.length);
  for (const [i, file] of small.data.files.entries()) {
    assert.equal(file.path, paths[i]);
    assert.equal(file.truncated, true);
    assert.equal(file.slices.length, 1);
    const page = file.slices[0];
    const count = page.text.split("\n").length;
    assert.ok(count > 0 && count < lines.length);
    assert.deepEqual(page, { start: 1, text: lines.slice(0, count).join("\n") });
    assert.ok(utf8Bytes(page.text) <= SMALL_BUDGET);
    assert.ok(utf8Bytes(lines.slice(0, count + 1).join("\n")) > SMALL_BUDGET);
    assert.deepEqual(file.remaining, [{ start: count + 1, end: lines.length }]);
  }
  assert.deepEqual((await run("read_slice", params)).data, small.data);
  assert.equal((await run("read_slice", params)).text, small.text);
});

it("scales the shared outline text and each path's serialized symbol budget", async (t) => {
  const { ctx, write, run } = setup(t);
  const paths = ["left.md", "right.md"];
  const headings = Array.from({ length: 80 }, (_, i) => `# ${i + 1} ${"中文".repeat(12)}`);
  for (const path of paths) write(path, headings.join("\n"));
  const params = { paths };
  const fallback = await run("outline", params);
  assert.ok(utf8Bytes(fallback.text) > SMALL_BUDGET && utf8Bytes(fallback.text) <= 24_000);
  record(fallback.data);
  assert.ok(Array.isArray(fallback.data.results));
  assert.equal(fallback.data.results.length, paths.length);
  for (const file of fallback.data.results) assert.equal(file.symbols.length, headings.length);

  Object.assign(ctx, { model: { contextWindow: SMALL_WINDOW } });
  const small = await run("outline", params);
  assert.equal(small.isError, false);
  assert.ok(utf8Bytes(small.text) <= SMALL_BUDGET);
  assert.match(small.text, /omitted by \d+-byte budget/);
  record(small.data);
  assert.ok(Array.isArray(small.data.results));
  assert.equal(small.data.results.length, paths.length);
  for (const [i, file] of small.data.results.entries()) {
    const all: readonly unknown[] = fallback.data.results[i].symbols;
    assert.equal(file.path, paths[i]);
    assert.equal(file.truncated, true);
    assert.ok(file.symbols.length > 0 && file.symbols.length < all.length);
    assert.deepEqual(file.symbols, all.slice(0, file.symbols.length));
    assert.equal(file.omittedSymbols, all.length - file.symbols.length);
    assert.ok(recordBytes(file.symbols) <= SMALL_BUDGET);
    assert.ok(recordBytes(all.slice(0, file.symbols.length + 1)) > SMALL_BUDGET);
  }
});

it("scales the locate text index and serialized reference records", async (t) => {
  const { ctx, write, run } = setup(t);
  const path = "callers.ts";
  write(
    path,
    Array.from({ length: 60 }, (_, i) => `target(${i}, '${"中文".repeat(35)}');`).join("\n"),
  );
  const params = { path, queries: ["target"], include: "refs", maxRefsPerQuery: 60 };
  const fallback = await run("locate", params);
  assert.ok(utf8Bytes(fallback.text) > SMALL_BUDGET && utf8Bytes(fallback.text) <= 24_000);
  record(fallback.data);
  assert.ok(Array.isArray(fallback.data.results));
  const [full] = fallback.data.results;
  assert.equal(full.refs.length, 1);
  assert.equal(full.refs[0][2].length, 60);

  Object.assign(ctx, { model: { contextWindow: SMALL_WINDOW } });
  const small = await run("locate", params);
  assert.ok(!small.isError);
  assert.ok(utf8Bytes(small.text) <= SMALL_BUDGET);
  assert.match(small.text, /index truncated/);
  record(small.data);
  assert.equal(small.data.truncated, true);
  assert.ok(Array.isArray(small.data.results));
  const [cut] = small.data.results;
  assert.equal(cut.refs.length, 1);
  const [refPath, enclosing, rows] = cut.refs[0];
  const allRows = full.refs[0][2];
  assert.ok(rows.length > 0 && rows.length < allRows.length);
  assert.deepEqual(cut.refs, [[path, null, allRows.slice(0, rows.length)]]);
  assert.equal(cut.omittedRefs, allRows.length - rows.length);
  assert.ok(recordBytes(cut.refs) <= SMALL_BUDGET);
  assert.ok(recordBytes([[refPath, enclosing, allRows.slice(0, rows.length + 1)]]) > SMALL_BUDGET);
});

it("scales locate definition body pages independently of the serialized index", async (t) => {
  const { ctx, write, run } = setup(t);
  const path = "body.ts";
  const lines = [
    "function target() {",
    ...Array.from({ length: 100 }, (_, i) => `  // ${i} ${"中文".repeat(20)}`),
    "}",
  ];
  write(path, lines.join("\n"));
  const params = { path, queries: ["target"], include: "defs", readDefs: true };
  const fallback = await run("locate", params);
  assert.ok(utf8Bytes(fallback.text) > SMALL_BUDGET && utf8Bytes(fallback.text) <= 24_000);
  record(fallback.data);
  assert.deepEqual(fallback.data.bodies, [{ path, start: 1, text: lines.join("\n") }]);

  Object.assign(ctx, { model: { contextWindow: SMALL_WINDOW } });
  const small = await run("locate", params);
  assert.ok(!small.isError);
  assert.ok(utf8Bytes(small.text) <= SMALL_BUDGET);
  assert.match(small.text, /truncated at L\d+/);
  record(small.data);
  assert.equal(small.data.truncated, true);
  assert.deepEqual(small.data.results, fallback.data.results);
  assert.ok(Array.isArray(small.data.bodies) && small.data.bodies.length === 1);
  const [body] = small.data.bodies;
  const count = body.text.split("\n").length;
  assert.ok(count > 0 && count < lines.length);
  assert.deepEqual(body, {
    path,
    start: 1,
    text: lines.slice(0, count).join("\n"),
    truncated: true,
  });
  assert.ok(utf8Bytes(body.text) <= SMALL_BUDGET);
  assert.ok(utf8Bytes(lines.slice(0, count + 1).join("\n")) > SMALL_BUDGET);
});

it("advises how to recover a long definition line using the active read_slice budget", async (t) => {
  const { ctx, write, run } = setup(t);
  const path = "long.ts";
  const line = `function target() { return '${"x".repeat(6000)}'; }`;
  write(path, line);
  const params = { path, queries: ["target"], include: "defs", readDefs: true };

  // Both windows give locate 4096 bytes; only the read_slice budget changes.
  Object.assign(ctx, { model: { contextWindow: SMALL_WINDOW } });
  const small = await run("locate", params);
  assert.match(small.text, /single line L1 is \d+ bytes/);
  assert.match(small.text, /use bash\/python to inspect the full line/);
  assert.doesNotMatch(small.text, /read just this range in a separate call/);
  assert.ok(utf8Bytes(small.text) <= SMALL_BUDGET);

  Object.assign(ctx, { model: { contextWindow: 32_000 } });
  const larger = await run("locate", params);
  assert.match(larger.text, /single line L1 is \d+ bytes/);
  assert.match(larger.text, /read just this range in a separate call/);
  assert.doesNotMatch(larger.text, /use bash\/python/);
  assert.ok(utf8Bytes(larger.text) <= SMALL_BUDGET);

  const recovered = await run("read_slice", { path, ranges: [{ start: 1, end: 1 }] });
  assert.ok(recovered.text.includes(line));
});
