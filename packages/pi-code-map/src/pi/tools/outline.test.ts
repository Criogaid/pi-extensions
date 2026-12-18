import assert from "node:assert/strict";
import { utf8Bytes } from "../../core/text.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { checkError, record, setup } from "../tool-fixture.testing.ts";

it("uses a null signature slot for nested directory symbols and returns directly readable paths", async (t) => {
  const { cwd, write, run } = setup(t);
  mkdirSync(join(cwd, "src"));
  const path = "src/client.py";
  write(path, "class Client:\n    def send(self):\n        pass\n");
  write("src/broken.ts", "a\0b");
  const { data, text } = await run("outline", { paths: ["src", path], maxDepth: 1 });
  assert.match(text, /broken\.ts: .*NUL[\s\S]*client\.py .*Client\.send/);
  record(data);
  assert.ok(Array.isArray(data.results));
  const [directory, file] = data.results;
  const [broken, client] = directory.files;
  checkError(broken, "UNSUPPORTED_TEXT");
  assert.equal(broken.path, "src/broken.ts");
  assert.deepEqual(client, {
    path,
    symbols: [
      ["Client", 1, 3, "class"],
      ["Client.send", 2, 3, "method", null, 1],
    ],
  });
  const method = ["Client.send", 2, 3, "method", "def send(self):", 1];
  assert.deepEqual(file, { path, symbols: [["Client", 1, 3, "class", "class Client:"], method] });
  const [query, start, end] = client.symbols[1];
  const slice = await run("read_slice", { path: client.path, ranges: [{ start, end }] });
  assert.deepEqual(slice.data, {
    files: [{ path, slices: [{ start: 2, text: "    def send(self):\n        pass" }] }],
  });
  const located = await run("locate", { path, queries: [query], include: "defs" });
  assert.deepEqual(located.data, { results: [{ query, defs: [[path, method]] }] });
});

it("counts omitted directory symbols after filtering without marking a budget cut", async (t) => {
  const { write, run } = setup(t);
  const names = Array.from({ length: 8 }, (_, i) => "keep" + i);
  write(
    "items.ts",
    ["function drop() {}", ...names.map((name) => "function " + name + "() {}")].join("\n"),
  );
  const { data, text } = await run("outline", { paths: ["."], filter: "keep" });
  assert.match(text, /keep5.*\+2 more/);
  assert.doesNotMatch(text, /drop|keep6/);
  record(data);
  assert.ok(Array.isArray(data.results));
  const [directory] = data.results;
  assert.ok(
    !("truncated" in directory || "unscannedFiles" in directory || "omittedFiles" in directory),
  );
  assert.equal(directory.files.length, 1);
  assert.equal(directory.files[0].omittedSymbols, 2);
  assert.deepEqual(
    directory.files[0].symbols,
    names.slice(0, 6).map((name, i) => [name, i + 2, i + 2, "function"]),
  );
});

it("distinguishes unscanned files from scanned directory rows omitted by the display budget", async (t) => {
  const { write, run } = setup(t);
  const source = Array.from(
    { length: 6 },
    (_, i) => "function item" + i + "x".repeat(110) + "() {}",
  ).join("\n");
  for (let i = 60; i >= 0; i--) write("row" + String(i).padStart(2, "0") + ".ts", source);
  const { text, data } = await run("outline", { paths: ["."] });
  assert.ok(utf8Bytes(text) <= 24_000);
  const displayed = text.match(/^row\d+\.ts /gm)?.length ?? 0;
  assert.ok(displayed > 0 && displayed < 60);
  assert.match(text, /1 files? (?:not scanned|unscanned)/i);
  assert.match(text, new RegExp(60 - displayed + " scanned files not shown", "i"));
  record(data);
  assert.ok(Array.isArray(data.results));
  const [directory] = data.results;
  assert.equal(directory.unscannedFiles, 1);
  const omitted = 60 - directory.files.length;
  assert.equal(directory.omittedFiles, omitted || undefined);
  assert.equal(directory.truncated, omitted ? true : undefined);
  assert.ok(directory.files.length > 0 && directory.files.length <= 60);
  for (const [i, file] of directory.files.entries()) {
    assert.equal(file.path.replace(/^\.\//, ""), "row" + String(i).padStart(2, "0") + ".ts");
    assert.equal(file.symbols.length, 6);
  }
});
