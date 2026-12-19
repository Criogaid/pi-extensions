import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { sliceForTest as readSlice } from "./code-map.testing.ts";

const sharedDeclarationCases = [
  {
    title: "includes each overload and the implementation of a referenced function",
    declarations: [
      "function convert(value: string): string;",
      "function convert(value: number): number;",
      "function convert(value: string | number) { return value; }",
    ],
    selected: "function use() { return convert(1); }",
  },
  {
    title: "includes both declarations of a referenced merged interface",
    declarations: ["interface Options { name: string; }", "interface Options { count: number; }"],
    selected: "function use(options: Options) { return options.name; }",
  },
  {
    title: "includes a constant and type that share a referenced name",
    declarations: ["const Options = { count: 1 };", "type Options = { count: number };"],
    selected: "function use(): Options { return Options; }",
  },
];

for (const { title, declarations, selected } of sharedDeclarationCases) {
  it(title, async () => {
    const source = [...declarations, "", selected].join("\n");
    const plain = await readSlice("sample.ts", { source, symbols: ["use"] });
    const bundled = await readSlice("sample.ts", { source, symbols: ["use"], bundle: "local" });
    const [primary, dependencies] = bundled.text.split("=== LOCAL DEPENDENCIES ===\n");

    assert.ok(primary.includes(selected));
    for (const declaration of declarations) {
      assert.ok(!plain.text.includes(declaration), plain.text);
      assert.ok(dependencies?.split("\n").includes(declaration), bundled.text);
    }
    assert.doesNotMatch(bundled.text, /ambiguous/);
  });
}

it("follows a shadowing parameter without including the outer declaration", async () => {
  const source = [
    "const callback = () => 0;",
    "type Callback = () => number;",
    "function use(callback: Callback) { return callback(); }",
  ].join("\n");

  const result = await readSlice("sample.ts", { source, symbols: ["use"], bundle: "local" });
  assert.match(result.text, /=== LOCAL DEPENDENCIES ===\n.*\ntype Callback = \(\) => number;/);
  assert.doesNotMatch(result.text, /const callback/);
});

it("includes dependencies from every symbol matching the requested name", async () => {
  const source = [
    "const defaultName = 'sample';",
    "type Count = number;",
    "const Config = { name: defaultName };",
    "type Config = { count: Count };",
  ].join("\n");

  const result = await readSlice("sample.ts", { source, symbols: ["Config"], bundle: "local" });
  const [primary, dependencies] = result.text.split("=== LOCAL DEPENDENCIES ===\n");
  assert.match(primary, /const Config = \{ name: defaultName \};/);
  assert.match(primary, /type Config = \{ count: Count \};/);
  assert.match(dependencies ?? "", /const defaultName = 'sample';\ntype Count = number;/);
  assert.doesNotMatch(result.text, /ambiguous/);
});

it("bundles the private method used by the selected code", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slice-private-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "counter.ts");
  writeFileSync(
    path,
    [
      "class Counter {",
      "  run() { return this.#step(); }",
      "  #step() { return 1; }",
      "  #unused() { return 0; }",
      "}",
    ].join("\n"),
  );

  const result = await readSlice(path, { symbols: ["Counter.run"], bundle: "local" });
  const [primary, dependencies] = result.text.split("=== LOCAL DEPENDENCIES ===\n");
  assert.match(primary, /^ {2}run\(\) \{ return this\.#step\(\); \}$/m);
  assert.match(dependencies ?? "", /^ {2}#step\(\) \{ return 1; \}$/m, result.text);
  assert.doesNotMatch(result.text, /#unused/);
});
