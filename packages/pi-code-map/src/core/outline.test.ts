import assert from "node:assert/strict";
import { utf8Bytes } from "./text.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { computeLineHash, formatAnchoredLine } from "./hash.ts";
import { formatOutline, outlineFile } from "./outline.ts";
import { maskMarkdownHtmlComments } from "./outline/markdown.ts";
import { sliceForTest as readSlice } from "./code-map.testing.ts";

describe("outlineFile (multi-language WASM + Markdown)", () => {
  for (const prefix of ["", "a"]) {
    it(`keeps whole emoji in a long Markdown heading with ${prefix.length} extra ASCII characters`, async () => {
      const title = prefix + "🙂".repeat(100);
      const out = await outlineFile("long.md", { source: `# ${title}\n` });
      assert.equal(out.entries[0].name, title);
      assert.equal(out.entries[0].signature, `# ${prefix}${"🙂".repeat(79)}…`);
    });
  }

  for (const [prefix, emojiCount] of [
    ["", 67],
    ["a", 66],
  ] as const) {
    it(`keeps whole emoji in a long TypeScript signature with ${prefix.length} extra ASCII characters`, async () => {
      const parameterStart = 'function sample(value: "';
      const source = `${parameterStart}${prefix}${"🙂".repeat(100)}") { return value; }`;
      const out = await outlineFile("long.ts", { source });
      assert.equal(out.entries[0].name, "sample");
      assert.equal(
        out.entries[0].signature,
        `${parameterStart}${prefix}${"🙂".repeat(emojiCount)}, …)`,
      );
    });
  }

  it("extracts Go functions, methods, and struct types with exact spans", async () => {
    const src = [
      "package svc",
      "",
      "type Config struct {",
      "  Port int",
      "}",
      "",
      "func Helper(x int) int {",
      "  return x + 1",
      "}",
      "",
      "func (c *Config) Start() error {",
      "  return nil",
      "}",
    ].join("\n");
    const out = await outlineFile("demo.go", { source: src });
    assert.equal(out.language, "go");
    const names = out.entries.map((e) => e.name);
    assert.deepEqual(names, ["Config", "Helper", "Start"]);
    assert.equal(out.entries[2].startLine, 11);
    assert.equal(out.entries[2].endLine, 13);
  });

  it("extracts C++ namespaces, classes, and pointer-returning functions", async () => {
    const src = [
      "namespace LE {",
      "class Hook {",
      "public:",
      "  void* Install(int flags) {",
      "    return nullptr;",
      "  }",
      "};",
      "}",
    ].join("\n");
    const out = await outlineFile("hook.cpp", { source: src });
    assert.equal(out.language, "cpp");
    assert.ok(out.entries.some((e) => e.name === "LE"));
    assert.ok(out.entries.some((e) => e.name === "Hook"));
    assert.ok(out.entries.some((e) => e.name === "Install"));
  });

  it("extracts C# namespace, class, and methods", async () => {
    const src = [
      "namespace LEProc {",
      "  public class Program {",
      "    public static void Main(string[] args) {",
      "      return;",
      "    }",
      "  }",
      "}",
    ].join("\n");
    const out = await outlineFile("Program.cs", { source: src });
    assert.equal(out.language, "c_sharp");
    assert.ok(out.entries.some((e) => e.name === "Program"));
    assert.ok(out.entries.some((e) => e.name === "Main"));
  });

  it("extracts Markdown headings ignoring fenced code blocks", async () => {
    const src = [
      "# Title",
      "intro",
      "```bash",
      "# not a heading",
      "```",
      "## Section A",
      "line 1",
      "## Section B",
      "line 2",
    ].join("\n");
    const out = await outlineFile("doc.md", { source: src });
    assert.equal(out.language, "markdown");
    assert.deepEqual(
      out.entries.map((e) => [e.name, e.startLine, e.endLine]),
      [
        ["Title", 1, 9],
        ["Section A", 6, 7],
        ["Section B", 8, 9],
      ],
    );
    assert.ok(formatOutline(out).includes("[L6-7] ## Section A"));
  });

  it("joins multi-line aligned 12-line Win32 C++ signatures completely through closing paren and supports filtering", async () => {
    const src = [
      "LRESULT",
      "NTAPI",
      "LepNtUserMessageCall(",
      "    HWND         Window,",
      "    UINT         Message,",
      "    WPARAM       wParam,",
      "    LPARAM       lParam,",
      "    ULONG_PTR    xParam,",
      "    ULONG        xpfnProc,",
      "    ULONG        Flags",
      ")",
      "{",
      "    return 0;",
      "}",
      "",
      "void OtherHelper() {",
      "    return;",
      "}",
      "",
    ].join("\n");
    const full = await outlineFile("User32Hook.cpp", { source: src });
    // Trailing newline terminates the last line (hashline parity: 18 lines, not 19).
    assert.equal(full.totalLines, 18);
    const callEntry = full.entries.find((e) => e.name === "LepNtUserMessageCall");
    assert.ok(callEntry);
    assert.equal(
      callEntry.signature,
      "LRESULT NTAPI LepNtUserMessageCall(HWND Window, UINT Message, WPARAM wParam, LPARAM lParam, ULONG_PTR xParam, ULONG xpfnProc, ULONG Flags)",
    );

    const filtered = await outlineFile("User32Hook.cpp", { source: src, filter: "messagecall" });
    assert.equal(filtered.entries.length, 1);
    assert.equal(filtered.entries[0].name, "LepNtUserMessageCall");
    assert.equal(filtered.totalSymbols, 2);
  });

  it("enforces maxBytes budget on formatOutline without truncating mid-line", async () => {
    const funcs = Array.from(
      { length: 40 },
      (_, i) => `export function fnNumber${i}(arg: string) {\n  return arg;\n}`,
    ).join("\n");
    const out = await outlineFile("many.ts", { source: funcs });
    const text = formatOutline(out, { maxBytes: 420 });
    assert.ok(utf8Bytes(text) <= 420, `expected <= 420 bytes, got ${utf8Bytes(text)}`);
    assert.ok(text.includes("omitted"));
  });

  it("traverses C/C++ #ifndef/#ifdef include guards and keeps template classes visible", async () => {
    const src = [
      "#ifndef GUARD_H",
      "#define GUARD_H",
      "namespace lep {",
      "#ifdef _WIN64",
      "template <typename K, typename V>",
      "class HashTable {",
      "public:",
      "  V* Lookup(K key) { return nullptr; }",
      "};",
      "#endif",
      "}",
      "#endif",
    ].join("\n");
    const out = await outlineFile("HashTable.h", { source: src });
    assert.ok(out.entries.some((e) => e.name === "HashTable"));
    assert.ok(
      out.entries.some((e) => e.name === "Lookup" && e.qualifiedName === "lep::HashTable::Lookup"),
    );
  });

  it("uses AST body boundary so destructured params with { are never truncated", async () => {
    const src = [
      "export function describeEditOp({ meaning, required }: { meaning: string; required: boolean }) {",
      "  return meaning;",
      "}",
    ].join("\n");
    const out = await outlineFile("edit.ts", { source: src });
    assert.equal(out.entries.length, 1);
    assert.ok(out.entries[0].signature.includes("{ meaning, required }"));
  });

  it("covers TS .d.mts overloads, Go grouped type(), Rust trait methods, and Java compact constructors", async () => {
    const tsDts =
      "export declare function Compile(schema: unknown): void;\nexport declare function Compile(schema: unknown, refs: unknown[]): void;\n";
    const tsOut = await outlineFile("compile.d.mts", { source: tsDts });
    assert.equal(tsOut.entries.filter((e) => e.name === "Compile").length, 2);

    const goSrc =
      "package cfg\ntype (\n  ClientConfig struct { Host string }\n  ServerConfig struct { Port int }\n)\n";
    const goOut = await outlineFile("config.go", { source: goSrc });
    assert.ok(goOut.entries.some((e) => e.name === "ServerConfig"));

    // Single-spec multiline Go type declaration must keep the `type` keyword line (L1-L2).
    const goMultilineType = "package cfg\ntype\nFoo struct {\n  X int\n}\n";
    const goSingleOut = await outlineFile("single.go", { source: goMultilineType });
    const fooEntry = goSingleOut.entries.find((e) => e.name === "Foo");
    assert.ok(fooEntry);
    assert.equal(fooEntry.startLine, 2);
    assert.equal(fooEntry.endLine, 5);

    const rsSrc =
      "pub trait AgentGraphStore {\n  fn get(&self, id: &str) -> Option<String>;\n  fn put(&mut self, id: &str);\n}\n";
    const rsOut = await outlineFile("store.rs", { source: rsSrc });
    assert.ok(rsOut.entries.some((e) => e.name === "get"));
    assert.ok(rsOut.entries.some((e) => e.name === "put"));

    const javaSrc =
      "public record Pair(int a, int b) {\n  public Pair {\n    if (a < 0) throw new IllegalArgumentException();\n  }\n}\n";
    const javaOut = await outlineFile("Pair.java", { source: javaSrc });
    assert.ok(javaOut.entries.some((e) => e.name === "Pair" && e.kind === "constructor"));
  });

  it("handles CommonMark fences (4 backticks), BOM first heading, indented headings, and ## C#", async () => {
    const src = [
      "\uFEFF# Root Title",
      "````markdown",
      "```",
      "## Fake Heading Inside Fence",
      "````",
      "   ## C#",
      "body",
      "###### Deep Level Six",
      "end",
    ].join("\n");
    const out = await outlineFile("doc.md", { source: src, maxDepth: 4 });
    assert.deepEqual(
      out.entries.map((e) => e.name),
      ["Root Title", "C#", "Deep Level Six"],
    );
  });

  it("qualifies Go receiver methods for symbol selection", async () => {
    const goSrc = [
      "package svc",
      "type Alpha struct{}",
      "type Beta struct{}",
      "func (a *Alpha) Save() {}",
      "func (b Beta) Save() {}",
      "func (g *Gen[T]) Save() {}",
    ].join("\n");
    const goOut = await outlineFile("methods.go", { source: goSrc });
    assert.ok(goOut.entries.some((e) => e.qualifiedName === "Alpha.Save"));
    assert.ok(goOut.entries.some((e) => e.qualifiedName === "Beta.Save"));
    assert.ok(goOut.entries.some((e) => e.qualifiedName === "Gen.Save"));
    const onlyAlphaGo = await readSlice("methods.go", { source: goSrc, symbols: ["Alpha.Save"] });
    assert.equal(onlyAlphaGo.resolvedRanges.length, 1);
    assert.ok(onlyAlphaGo.text.includes("func (a *Alpha) Save()"));
    assert.ok(!onlyAlphaGo.text.includes("func (b Beta) Save()"));
  });

  it("qualifies Rust generic impl methods and preserves attributes", async () => {
    const rsSrc = [
      "#[inline]",
      "pub fn top_fn() {}",
      "impl<T> crate::Beta<T> {",
      "  #[allow(dead_code)]",
      "  pub fn save(&self) {}",
      "}",
    ].join("\n");
    const rsOut = await outlineFile("mod.rs", { source: rsSrc, maxDepth: 3 });
    const topFn = rsOut.entries.find((e) => e.name === "top_fn");
    assert.ok(topFn);
    assert.equal(topFn.startLine, 1);
    assert.equal(topFn.nameLine, 2);
    const rsSave = await readSlice("mod.rs", { source: rsSrc, symbols: ["Beta::save"] });
    assert.equal(rsSave.resolvedRanges.length, 1);
    assert.ok(rsSave.text.includes("#[allow(dead_code)]"));
    assert.ok(rsSave.text.includes("pub fn save(&self)"));
  });

  it("extracts TypeScript namespaces, bindings, and decorated methods", async () => {
    const tsSrc = [
      "namespace N {",
      "  export function f() { return 1; }",
      "}",
      "export const MAX_EDIT_OPS = 64;",
      "const first = () => 1, second = () => 2;",
      "class D {",
      "  @dec",
      "  method() { return 1; }",
      "}",
    ].join("\n");
    const tsOut = await outlineFile("gaps.ts", { source: tsSrc, maxDepth: 3 });
    assert.ok(tsOut.entries.some((e) => e.qualifiedName === "N"));
    assert.ok(tsOut.entries.some((e) => e.qualifiedName === "N.f"));
    assert.ok(tsOut.entries.some((e) => e.name === "MAX_EDIT_OPS"));
    assert.ok(tsOut.entries.some((e) => e.name === "first"));
    assert.ok(tsOut.entries.some((e) => e.name === "second"));
    const dMethod = tsOut.entries.find((e) => e.qualifiedName === "D.method");
    assert.ok(dMethod);
    assert.equal(dMethod.startLine, 7);
    assert.equal(dMethod.endLine, 8);
    assert.equal(dMethod.nameLine, 8);
    const secondSlice = await readSlice("gaps.ts", { source: tsSrc, symbols: ["second"] });
    assert.equal(secondSlice.missingSymbols.length, 0);
    assert.ok(secondSlice.text.includes("second = () => 2"));
  });

  it("extracts C++ types, constants, and macro spans", async () => {
    const cppSrc = [
      "typedef struct MyNode {",
      "  int x;",
      "} MyNode;",
      "typedef int First, Second;",
      "typedef int (*Callback)(int);",
      "typedef struct A { void save() {} } A;",
      "using Size = unsigned long;",
      "struct Tag { int a; } instance;",
      "#define F(x) (x)",
      "int next() { return 0; }",
      "static const int MAX_SZ = 128;",
      "static const int UNINIT_CONST;",
    ].join("\n");
    const cppOut = await outlineFile("types.cpp", { source: cppSrc, maxDepth: 3 });
    assert.ok(cppOut.entries.some((e) => e.name === "MyNode" && e.kind === "type"));
    assert.ok(cppOut.entries.some((e) => e.name === "First"));
    assert.ok(cppOut.entries.some((e) => e.name === "Second"));
    assert.ok(cppOut.entries.some((e) => e.name === "Callback"));
    assert.ok(cppOut.entries.some((e) => e.qualifiedName === "A::save"));
    assert.ok(cppOut.entries.some((e) => e.name === "Size"));
    assert.ok(cppOut.entries.some((e) => e.name === "Tag"));
    assert.ok(cppOut.entries.some((e) => e.name === "MAX_SZ"));
    assert.ok(cppOut.entries.some((e) => e.name === "UNINIT_CONST"));
    const macroF = cppOut.entries.find((e) => e.name === "F");
    assert.ok(macroF);
    assert.equal(macroF.startLine, 9);
    assert.equal(macroF.endLine, 9, "#define span must not bleed onto the next line");
  });

  it("extracts destructured and ambient TypeScript exports", async () => {
    const tsExtra = [
      "export const { source: renamed, x = 1, ...rest } = obj;",
      "export declare",
      "function ambient(): void;",
      "export declare",
      "let ambientVal: number;",
    ].join("\n");
    const tsExtraOut = await outlineFile("extra.ts", { source: tsExtra });
    assert.ok(tsExtraOut.entries.some((e) => e.name === "renamed"));
    assert.ok(tsExtraOut.entries.some((e) => e.name === "x"));
    assert.ok(tsExtraOut.entries.some((e) => e.name === "rest"));
    const ambFn = tsExtraOut.entries.find((e) => e.name === "ambient");
    assert.ok(ambFn);
    assert.equal(ambFn.startLine, 2);
    assert.ok(tsExtraOut.entries.some((e) => e.name === "ambientVal"));
  });

  it("qualifies C# file-scoped namespaces", async () => {
    const csFileScoped = "namespace N;\nclass A {\n  public void F() {}\n}\n";
    const csOut = await outlineFile("FileScoped.cs", { source: csFileScoped, maxDepth: 3 });
    assert.ok(csOut.entries.some((e) => e.qualifiedName === "N.A.F"));
  });

  it("extracts Go multiple constants", async () => {
    const goConstOut = await outlineFile("consts.go", {
      source: "package p\nconst Max = 1\nconst A, B = 1, 2\n",
    });
    assert.deepEqual(
      goConstOut.entries.map((e) => e.name),
      ["Max", "A", "B"],
    );
  });

  it("extracts Rust constants", async () => {
    const rsConstOut = await outlineFile("consts.rs", { source: "pub const MAX: usize = 1;\n" });
    assert.ok(rsConstOut.entries.some((e) => e.name === "MAX"));
  });

  it("handles nested Markdown fences and headings", async () => {
    const mdNested = "\uFEFF# A\n> ```\n> # inside\n\n# B\n> # Quoted\n- ## Listed\n#\nbody\n# C\n";
    const mdOut = await outlineFile("nested.md", { source: mdNested });
    assert.deepEqual(
      mdOut.entries.map((e) => [e.name, e.startLine, e.endLine]),
      [
        ["A", 1, 4],
        ["B", 5, 5],
        ["Quoted", 6, 7],
        ["Listed", 7, 7],
        ["C", 10, 10],
      ],
    );
  });

  it("bounds the formatted header of an empty file", async () => {
    assert.equal(
      utf8Bytes(formatOutline(await outlineFile("empty.bin", { source: "" }), { maxBytes: 10 })),
      10,
    );
  });

  it("extracts C++ prototypes, unions, and qualified methods", async () => {
    const cSrc = [
      "const int (*const table)(int) = 0;",
      "int worker(int x);",
      "struct Foo { void save(); };",
      "union Value { int x; void clear() {} };",
      "void Foo::save() {}",
    ].join("\n");
    const cOut = await outlineFile("header.cpp", { source: cSrc, maxDepth: 4 });
    assert.ok(cOut.entries.some((e) => e.name === "table"));
    assert.ok(cOut.entries.some((e) => e.name === "worker"));
    assert.ok(cOut.entries.some((e) => e.qualifiedName === "Foo::save"));
    assert.ok(cOut.entries.some((e) => e.name === "Value"));
    assert.ok(cOut.entries.some((e) => e.qualifiedName === "Value::clear"));
    const saveEntries = cOut.entries.filter(
      (e) => e.name === "save" && e.qualifiedName === "Foo::save",
    );
    assert.equal(
      saveEntries.length,
      2,
      "expected both prototype and out-of-line Foo::save to have short name 'save'",
    );

    const sliceC = await readSlice("header.cpp", {
      source: cSrc,
      symbols: ["table", "worker", "Foo::save", "Value::clear", "save"],
    });
    assert.deepEqual(sliceC.missingSymbols, []);
  });

  it("extracts JavaScript fields and class expressions", async () => {
    const jsSrc = [
      "class A {",
      "  bar = () => 1;",
      "}",
      "export const Repo = class {",
      "  save() { return 1; }",
      "};",
      "export default class {",
      "  method() { return 2; }",
      "}",
    ].join("\n");
    const jsOut = await outlineFile("mod.js", { source: jsSrc, maxDepth: 4 });
    assert.ok(jsOut.entries.some((e) => e.qualifiedName === "A.bar"));
    assert.ok(jsOut.entries.some((e) => e.qualifiedName === "Repo.save"));
    assert.ok(
      jsOut.entries.some((e) => e.name === "method" && e.qualifiedName === "default.method"),
    );
  });

  for (const [maxDepth, expected] of [
    [0, ["a", "d"]],
    [1, ["a", "a.b", "a.run", "d"]],
  ] as const) {
    it(`lists CommonJS exports at depth ${maxDepth} with disk and supplied source`, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "pi-outline-cjs-depth-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const path = join(dir, "exports.cjs");
      const source = "module.exports = { a: { b: { c: 1 }, run() {} }, d: 2 };";
      writeFileSync(path, source);

      const disk = await outlineFile(path, { maxDepth });
      const supplied = await outlineFile(path, { maxDepth, source });
      assert.deepEqual(
        disk.entries.map((entry) => entry.qualifiedName),
        expected,
      );
      assert.deepEqual(
        supplied.entries.map((entry) => entry.qualifiedName),
        expected,
      );
    });
  }

  it("handles Markdown list and blockquote fences", async () => {
    const md1 = await outlineFile("list-fence.md", { source: "# A\n- ```\n  # inside\n\n# B\n" });
    assert.deepEqual(
      md1.entries.map((e) => e.name),
      ["A", "B"],
    );

    const md2 = await outlineFile("ordered.md", { source: "123. item\n     ## Child\n# End\n" });
    assert.deepEqual(
      md2.entries.map((e) => e.name),
      ["Child", "End"],
    );

    const md3 = await outlineFile("indented-code.md", { source: "-     # literal\n" });
    assert.deepEqual(
      md3.entries.map((e) => e.name),
      [],
    );

    const md4 = await outlineFile("bq-indented-close.md", {
      source: "> ````\n>     ````\n> # hidden\n> ````\n# visible\n",
    });
    assert.deepEqual(
      md4.entries.map((e) => e.name),
      ["visible"],
    );
  });

  it("extracts C++ function pointer declarations and reference-returning functions", async () => {
    const cR4 = [
      "int (*const table)(int) = 0;",
      "int (*factory())(int);",
      "int &get();",
      "int &get() { return x; }",
    ].join("\n");
    const cR4Slice = await readSlice("r4.cpp", {
      source: cR4,
      symbols: ["table", "factory", "get"],
    });
    assert.deepEqual(cR4Slice.missingSymbols, []);
    const cR4Out = await outlineFile("r4.cpp", { source: cR4 });
    assert.equal(cR4Out.entries.filter((e) => e.name === "get").length, 2);
  });

  it("resolves anonymous default function exports", async () => {
    for (const [fname, src] of [
      ["def-fn.js", "export default function () { return 1; }\n"],
      ["def-gen.js", "export default function* () { yield 1; }\n"],
      ["def-fn.ts", "export default function (): number { return 1; }\n"],
    ]) {
      const sl = await readSlice(fname, { source: src, symbols: ["default"] });
      assert.deepEqual(sl.missingSymbols, [], `expected default export in ${fname}`);
    }
  });

  it("handles nested Markdown containers and HTML blocks", async () => {
    const md5 = await outlineFile("list-bq-fence.md", {
      source: "123. > ````\n     > # hidden\n     > ````\n# End\n",
    });
    assert.deepEqual(
      md5.entries.map((e) => e.name),
      ["End"],
    );

    const md6 = await outlineFile("list-bq-dedent.md", { source: "- > ````\n> # visible\n" });
    assert.deepEqual(
      md6.entries.map((e) => e.name),
      ["visible"],
    );

    const md7 = await outlineFile("para-interrupt.md", {
      source: "paragraph\n2. # fake\n# Real\n",
    });
    assert.deepEqual(
      md7.entries.map((e) => e.name),
      ["Real"],
    );

    const md8 = await outlineFile("html-block.md", { source: "<pre>\n# hidden\n</pre>\n# Real\n" });
    assert.deepEqual(
      md8.entries.map((e) => e.name),
      ["Real"],
    );
  });

  it("distinguishes C++ function declarations and pointer bindings", async () => {
    const cR5 = [
      "int (*factory(int factory))(int);",
      "int (*factory2(int))[4];",
      "int ((*cb))(int);",
      "int (Foo::*cb2)(int);",
      "const int *mut;",
      "int *const fixed = 0;",
    ].join("\n");
    const cR5Out = await outlineFile("r5.cpp", { source: cR5 });
    const factoryEntry = cR5Out.entries.find((e) => e.name === "factory");
    assert.ok(factoryEntry);
    assert.deepEqual(factoryEntry.paramSelfBindingSpans?.[1], [[18, 25]]);
    assert.ok(cR5Out.entries.some((e) => e.name === "factory2"));
    assert.ok(!cR5Out.entries.some((e) => e.name === "cb"));
    assert.ok(!cR5Out.entries.some((e) => e.name.includes("cb2")));
    assert.ok(!cR5Out.entries.some((e) => e.name === "mut"));
    assert.ok(cR5Out.entries.some((e) => e.name === "fixed"));
  });

  it("resolves parenthesized default exports", async () => {
    const parenDef = await readSlice("paren.js", {
      source: "export default (((function () {})));\n",
      symbols: ["default"],
    });
    assert.deepEqual(parenDef.missingSymbols, []);
  });

  it("handles Markdown HTML tag boundaries", async () => {
    const md9 = await outlineFile("div-slash.md", { source: "<div/foo\n# Visible\n" });
    assert.deepEqual(
      md9.entries.map((e) => e.name),
      ["Visible"],
    );

    const md10 = await outlineFile("nbsp-html.md", {
      source: "<div>\n\u00a0\n# hidden\n\n# Real\n",
    });
    assert.deepEqual(
      md10.entries.map((e) => e.name),
      ["Real"],
    );
  });

  it("keeps the original comment line in a Markdown list item's pre block", () => {
    const source = "- <pre>\n  <!-- sym -->\n  </pre>";
    assert.equal(maskMarkdownHtmlComments(source), source);
  });

  it("masks the comment after an incomplete div tag", () => {
    assert.equal(maskMarkdownHtmlComments("<div <!-- sym -->"), `<div ${" ".repeat(12)}`);
  });

  it("masks a multiline comment inside a div without touching the surrounding HTML", () => {
    const source = "<div>\n<!-- first\nsym\nlast -->tail\n</div>";
    assert.equal(
      maskMarkdownHtmlComments(source),
      ["<div>", " ".repeat(10), " ".repeat(3), `${" ".repeat(8)}tail`, "</div>"].join("\n"),
    );
  });

  it("masks an inline comment across a lazy blockquote continuation", () => {
    const masked = maskMarkdownHtmlComments("> text <!--\nsym --> tail").split("\n");
    assert.equal(masked[1], `${" ".repeat(8)}tail`);
  });

  it("extracts C++ constexpr and deeply parenthesized declarations", async () => {
    const cR6 = [
      "constexpr int *cePtr = nullptr;",
      "int (Foo::*const mpCb)(int) = nullptr;",
      "int (/* doc */ *commentFactory(int))[4];",
      `int (${"(".repeat(18)}*deepFactory(int)${")".repeat(18)})[4];`,
      `int (${"(".repeat(18)}*deepPtr${")".repeat(18)})(int);`,
    ].join("\n");
    const cR6Out = await outlineFile("r6.cpp", { source: cR6 });
    const r6Names = cR6Out.entries.map((e) => e.name);
    assert.ok(r6Names.includes("cePtr"), `expected constexpr pointer:\n${r6Names.join(", ")}`);
    assert.ok(
      r6Names.includes("mpCb"),
      `expected clean member-pointer name:\n${r6Names.join(", ")}`,
    );
    assert.ok(
      !r6Names.some((n) => n.includes("Foo::")),
      `must not include Foo:: in name:\n${r6Names.join(", ")}`,
    );
    assert.ok(r6Names.includes("commentFactory"));
    assert.ok(r6Names.includes("deepFactory"));
    assert.ok(!r6Names.includes("deepPtr"));
  });

  it("handles commented and multiline default exports", async () => {
    const jsCommentDef = await outlineFile("r6-comment.js", {
      source: `export default ${"(".repeat(18)}/* doc */ function () {}${")".repeat(18)};\n`,
    });
    assert.deepEqual(
      jsCommentDef.entries.map((e) => e.name),
      ["default"],
    );

    const tsExportEq = await outlineFile("r6-eq.ts", { source: "export = (function () {});\n" });
    assert.deepEqual(tsExportEq.entries, []);

    for (const file of ["r6-multiline.js", "r6-multiline.ts"]) {
      const ml = await outlineFile(file, { source: "export\ndefault (function () {});\n" });
      assert.equal(ml.entries.length, 1, `expected 1 default export in ${file}`);
      assert.equal(ml.entries[0].name, "default");
      assert.equal(ml.entries[0].nameLine, 2);
    }
  });

  it("handles nonbreaking spaces after Markdown HTML tag names", async () => {
    const mdNbspTag = await outlineFile("nbsp-tag.md", {
      source: "<div\u00a0x\n# VisibleDiv\n\n<pre\u00a0x\n# VisiblePre\n",
    });
    assert.deepEqual(
      mdNbspTag.entries.map((e) => e.name),
      ["VisibleDiv", "VisiblePre"],
    );
  });

  it("extracts TSX default arrow functions", async () => {
    const tsxArrow = await outlineFile("r7-arrow.tsx", {
      source: "export default () => <div/>;\n",
    });
    assert.equal(tsxArrow.entries.length, 1);
    assert.equal(tsxArrow.entries[0].name, "default");
    assert.equal(tsxArrow.entries[0].nameLine, 1);
  });

  it("extracts conditional Python definitions", async () => {
    const pyCond = await outlineFile("r7-cond.py", {
      source: [
        'if sys.platform == "win32":',
        "    def platform_name():",
        '        return "win"',
        "else:",
        "    def platform_name():",
        '        return "unix"',
      ].join("\n"),
    });
    assert.equal(pyCond.entries.length, 2);
    assert.deepEqual(
      pyCond.entries.map((e) => e.name),
      ["platform_name", "platform_name"],
    );
    assert.deepEqual(
      pyCond.entries.map((e) => [e.startLine, e.endLine]),
      [
        [2, 3],
        [5, 6],
      ],
    );
  });

  it("extracts and resolves Java enum methods", async () => {
    const javaEnum = await outlineFile("r7-enum.java", {
      source: "enum Kind { A; public int code(){return 1;} }\n",
    });
    assert.deepEqual(
      javaEnum.entries.map((e) => e.qualifiedName),
      ["Kind", "Kind.code"],
    );
    const javaSlice = await readSlice("r7-enum.java", {
      source: "enum Kind { A; public int code(){return 1;} }\n",
      symbols: ["Kind.code"],
    });
    assert.deepEqual(javaSlice.missingSymbols, []);
  });

  it("extracts default arrow functions with expression bodies", async () => {
    for (const src of ["export default x => x + 1;\n", "export default () => result;\n"]) {
      const arr = await outlineFile("r8-arrow.js", { source: src });
      assert.equal(arr.entries.length, 1);
      assert.equal(arr.entries[0].name, "default");
      assert.equal(arr.entries[0].nameLine, 1);
    }
  });

  it("extracts parenthesized class expressions", async () => {
    const parenCls = await outlineFile("r8-paren-cls.ts", {
      source: "export const Service = (class { run(){} });\n",
    });
    assert.deepEqual(
      parenCls.entries.map((e) => e.qualifiedName),
      ["Service", "Service.run"],
    );
  });

  it("extracts Python loop definitions", async () => {
    const pyLoops = await outlineFile("r8-loops.py", {
      source:
        "for attempt in range(1):\n    def retry():\n        return attempt\nwhile True:\n    def stop():\n        return 0\n    break\n",
    });
    assert.deepEqual(
      pyLoops.entries.map((e) => e.name),
      ["retry", "stop"],
    );
  });

  it("extracts Go interface methods", async () => {
    const goIface = await outlineFile("r8-iface.go", {
      source: "package p\ntype Store interface {\n\tSave() error\n}\n",
    });
    assert.deepEqual(
      goIface.entries.map((e) => e.qualifiedName),
      ["Store", "Store.Save"],
    );
  });

  it("extracts Java annotation elements", async () => {
    const javaAnno = await outlineFile("r8-anno.java", {
      source: '@interface Mark {\n  String value() default "";\n}\n',
    });
    assert.deepEqual(
      javaAnno.entries.map((e) => e.qualifiedName),
      ["Mark", "Mark.value"],
    );
  });

  it("extracts C# operators", async () => {
    const csOp = await outlineFile("r8-op.cs", {
      source:
        "class Calculator {\n  public static Calculator operator +(Calculator a, Calculator b) => a;\n}\n",
    });
    assert.deepEqual(
      csOp.entries.map((e) => e.qualifiedName),
      ["Calculator", "Calculator.operator +"],
    );
  });

  it("extracts TypeScript class expressions with type operators", async () => {
    for (const src of [
      "export const S = class { run(){} } satisfies unknown;\n",
      "export const S = class { run(){} } as unknown;\n",
    ]) {
      const satOut = await outlineFile("r9-sat.ts", { source: src });
      assert.deepEqual(
        satOut.entries.map((e) => e.qualifiedName),
        ["S", "S.run"],
      );
    }
  });

  it("preserves declaration spans in global blocks", async () => {
    const dgOut = await outlineFile("r9-global.d.ts", {
      source: "// header\ndeclare global {\n  interface First {}\n  interface Second {}\n}\n",
    });
    const secondEntry = dgOut.entries.find((e) => e.name === "Second");
    assert.ok(secondEntry);
    assert.equal(secondEntry.startLine, 4);
    assert.equal(secondEntry.endLine, 4);
  });

  it("extracts parenthesized Go interfaces", async () => {
    const goParenIface = await outlineFile("r9-paren-iface.go", {
      source: "package p\ntype Store (interface {\n\tSave() error\n})\n",
    });
    assert.deepEqual(
      goParenIface.entries.map((e) => e.qualifiedName),
      ["Store", "Store.Save"],
    );
  });

  it("extracts C# destructors", async () => {
    const csDtor = await outlineFile("r9-dtor.cs", {
      source: "class Socket {\n  public Socket() {}\n  ~Socket() {}\n}\n",
    });
    assert.deepEqual(
      csDtor.entries.map((e) => e.qualifiedName),
      ["Socket", "Socket.Socket", "Socket.~Socket"],
    );
  });

  it("extracts Markdown Setext headings", async () => {
    const mdSetext = await outlineFile("r9-setext.md", {
      source: "# Build\nsteps\n\nInstall\n=======\ndone\n",
    });
    assert.equal(mdSetext.entries.length, 2);
    assert.equal(mdSetext.entries[0].name, "Build");
    assert.equal(mdSetext.entries[0].endLine, 3);
    assert.equal(mdSetext.entries[1].name, "Install");
    assert.equal(mdSetext.entries[1].startLine, 4);
  });

  it("handles link reference definitions before Setext underlines", async () => {
    const mdRefSetext = await outlineFile("r10-ref-setext.md", {
      source: "[ref]: /url\nInstall\n=======\nbody\n",
    });
    assert.equal(mdRefSetext.entries.length, 1);
    assert.equal(mdRefSetext.entries[0].name, "Install");
    assert.equal(mdRefSetext.entries[0].startLine, 2);

    const mdRefHr = await outlineFile("r10-ref-hr.md", {
      source: "[ref]: /url\n---\n",
    });
    assert.deepEqual(mdRefHr.entries, []);
  });

  it("handles multiline link reference titles before Setext headings", async () => {
    const mdRefMl = await outlineFile("r11-ref-ml.md", {
      source: '[ref]: /url "a\nlong title"\nInstall\n=======\n',
    });
    assert.equal(mdRefMl.entries.length, 1);
    assert.equal(mdRefMl.entries[0].name, "Install");
    assert.equal(mdRefMl.entries[0].startLine, 3);
  });

  it("qualifies C# explicit interface implementations", async () => {
    const csExpIface = await outlineFile("r11-exp-iface.cs", {
      source:
        "interface IA { void Run(); }\ninterface IB { void Run(); }\nclass Impl : IA, IB {\n  void IA.Run() {}\n  void IB.Run() {}\n}\n",
    });
    assert.ok(
      csExpIface.entries.some((e) => e.qualifiedName === "Impl.IA.Run" && e.startLine === 4),
    );
    assert.ok(
      csExpIface.entries.some((e) => e.qualifiedName === "Impl.IB.Run" && e.startLine === 5),
    );
  });

  it("extracts Rust associated types", async () => {
    const rsAssoc = await outlineFile("r11-assoc.rs", {
      source: "trait Store {\n  type Item;\n  fn get(&self) -> Self::Item;\n}\n",
    });
    assert.ok(rsAssoc.entries.some((e) => e.qualifiedName === "Store::Item" && e.startLine === 2));
  });

  it("handles multiline link reference labels before Setext headings", async () => {
    const mdRefMlLabel = await outlineFile("r12-ref-label.md", {
      source: "[long\nlabel]: /url\nInstall\n=======\n",
    });
    assert.equal(mdRefMlLabel.entries.length, 1);
    assert.equal(mdRefMlLabel.entries[0].name, "Install");
    assert.equal(mdRefMlLabel.entries[0].startLine, 3);
  });

  it("extracts Rust extern functions", async () => {
    const rsExtern = await outlineFile("r12-extern.rs", {
      source: 'extern "C" {\n  fn native_call();\n}\n',
    });
    assert.ok(rsExtern.entries.some((e) => e.name === "native_call" && e.startLine === 2));
  });

  it("handles lazy Setext headings and escaped link destinations", async () => {
    for (const src of ["> Getting\nStarted\n> =======\n", "- Getting\nStarted\n  =======\n"]) {
      const lazySetext = await outlineFile("r13-lazy.md", { source: src });
      assert.equal(lazySetext.entries.length, 1);
      assert.equal(lazySetext.entries[0].name, "Getting Started");
      assert.equal(lazySetext.entries[0].startLine, 1);
    }

    const mdEscGt = await outlineFile("r13-esc-gt.md", {
      source: "[docs]: <a\\>b>\nInstall\n=======\n",
    });
    assert.equal(mdEscGt.entries.length, 1);
    assert.equal(mdEscGt.entries[0].name, "Install");
    assert.equal(mdEscGt.entries[0].startLine, 2);
  });

  it("extracts TypeScript object type methods", async () => {
    const tsObjAlias = await outlineFile("r13-type-obj.ts", {
      source: "type Store = {\n  save(): void;\n};\n",
    });
    assert.deepEqual(
      tsObjAlias.entries.map((e) => e.qualifiedName),
      ["Store", "Store.save"],
    );
  });

  it("extracts Python type aliases", async () => {
    const pyTypeAlias = await outlineFile("r13-type.py", {
      source: "type UserId = int\ntype Box[T] = list[T]\n",
    });
    assert.deepEqual(
      pyTypeAlias.entries.map((e) => e.name),
      ["UserId", "Box"],
    );
  });

  it("extracts Rust unions", async () => {
    const rsUnion = await outlineFile("r13-union.rs", {
      source: "pub union Word {\n  pub bits: u32,\n  pub value: f32,\n}\n",
    });
    assert.deepEqual(
      rsUnion.entries.map((e) => e.name),
      ["Word"],
    );
  });

  it("handles ordered lists closing blockquotes before Setext underlines", async () => {
    const mdBqList = await outlineFile("r14-bq-list.md", { source: "> First\n2. two\n> ===\n" });
    assert.deepEqual(mdBqList.entries, []);
  });

  it("extracts TypeScript intersection type methods", async () => {
    const tsIntersect = await outlineFile("r14-intersect.ts", {
      source: "interface Base {}\ntype Store = Base & {\n  save(): void;\n};\n",
    });
    assert.deepEqual(
      tsIntersect.entries.map((e) => e.qualifiedName),
      ["Base", "Store", "Store.save"],
    );
  });

  it("extracts object literal methods", async () => {
    const jsObjLit = await outlineFile("r14-objlit.ts", {
      source: "export const Store = {\n  save() {}\n};\n",
    });
    assert.deepEqual(
      jsObjLit.entries.map((e) => e.qualifiedName),
      ["Store", "Store.save"],
    );
  });

  it("extracts hoisted JavaScript variables", async () => {
    const jsVarHoist = await outlineFile("r14-var-hoist.js", {
      source:
        "if (true) {\n  var calculate = () => 7;\n  const hidden = () => 8;\n}\nexport { calculate };\n",
    });
    assert.deepEqual(
      jsVarHoist.entries.map((e) => e.name),
      ["calculate"],
    );
  });

  it("extracts nested C++ template methods and conversion operators", async () => {
    const cppNestedTempl = await outlineFile("r14-nested-templ.cpp", {
      source:
        "template<class T> struct Outer { template<class U> void save(U); };\ntemplate<class T>\ntemplate<class U>\nvoid Outer<T>::save(U x) {}\n",
    });
    assert.ok(
      cppNestedTempl.entries.some(
        (e) => e.qualifiedName === "Outer<T>::save" && e.startLine === 2 && e.endLine === 4,
      ),
    );

    const cppOpCast = await outlineFile("r14-op-cast.cpp", {
      source:
        "struct Counter {\n  operator bool() const;\n  operator int() const { return 1; }\n};\n",
    });
    assert.ok(
      cppOpCast.entries.some(
        (e) => e.qualifiedName === "Counter::operator bool" && e.startLine === 2,
      ),
    );
    assert.ok(
      cppOpCast.entries.some(
        (e) => e.qualifiedName === "Counter::operator int" && e.startLine === 3,
      ),
    );
  });

  it("extracts Java enum constant methods", async () => {
    const javaEnumBody = await outlineFile("r14-enum-body.java", {
      source:
        'enum Result {\n  GOOD {\n    public String label() { return "ok"; }\n  };\n  public abstract String label();\n}\n',
    });
    assert.ok(
      javaEnumBody.entries.some(
        (e) => e.qualifiedName === "Result.GOOD.label" && e.startLine === 3,
      ),
    );
  });

  it("handles JavaScript bindings, hoisting, and default objects", async () => {
    const jsDestructObj = await outlineFile("r15-destruct.js", {
      source: "export const { value } = { value: 1,\n  save() {}\n};\n",
    });
    assert.deepEqual(
      jsDestructObj.entries.map((e) => e.qualifiedName),
      ["value"],
    );

    const jsStandaloneBlock = await outlineFile("r15-block.js", {
      source:
        "{\n  const hidden = 1;\n  let alsoHidden = () => 2;\n  var init = () => 3;\n}\nexport { init };\n",
    });
    assert.deepEqual(
      jsStandaloneBlock.entries.map((e) => e.name),
      ["init"],
    );

    const jsHoistClass = await outlineFile("r15-hoist-class.js", {
      source: "if (true) {\n  var Worker = class {\n    run() {}\n  };\n}\nexport { Worker };\n",
    });
    assert.deepEqual(
      jsHoistClass.entries.map((e) => e.qualifiedName),
      ["Worker", "Worker.run"],
    );

    const jsDefaultObj = await outlineFile("r15-default-obj.js", {
      source: "export default {\n  save() {}\n};\n",
    });
    assert.deepEqual(
      jsDefaultObj.entries.map((e) => e.qualifiedName),
      ["default", "default.save"],
    );
  });

  it("handles C++ qualified declarations, operators, and uppercase extensions", async () => {
    const cppMultilineQual = await outlineFile("r15-multiline-qual.cpp", {
      source: "namespace N { struct C { void run(); }; }\nvoid N::C::\nrun() {}\n",
    });
    assert.ok(
      cppMultilineQual.entries.some(
        (e) =>
          e.qualifiedName === "N::C::run" &&
          e.startLine === 2 &&
          e.endLine === 3 &&
          e.nameLine === 3,
      ),
    );

    const cppCommentCast = await outlineFile("r15-comment-cast.cpp", {
      source: "struct X {\n  operator /* note */ bool() const;\n};\n",
    });
    assert.ok(
      cppCommentCast.entries.some(
        (e) => e.qualifiedName === "X::operator bool" && e.startLine === 2,
      ),
    );

    const cppUpperC = await outlineFile("big.C", {
      source: "class Widget { public: void run(); };\n",
    });
    assert.deepEqual(
      cppUpperC.entries.map((e) => e.qualifiedName),
      ["Widget", "Widget::run"],
    );
  });

  it("handles Markdown tabs and Unicode whitespace", async () => {
    const mdTabCode = await outlineFile("r15-tab-code.md", { source: "> - \t# x\n" });
    assert.deepEqual(mdTabCode.entries, []);
    const mdTabHead = await outlineFile("r15-tab-head.md", { source: "> -\t  # x\n" });
    assert.deepEqual(
      mdTabHead.entries.map((e) => e.name),
      ["x"],
    );

    const mdU2028 = await outlineFile("r15-u2028.md", { source: "# Alpha\u2028Beta\n" });
    assert.deepEqual(
      mdU2028.entries.map((e) => e.name),
      ["Alpha\u2028Beta"],
    );

    const mdNbspAtx = await outlineFile("r15-nbsp-atx.md", { source: "# ##\u00a0\n" });
    assert.deepEqual(
      mdNbspAtx.entries.map((e) => e.name),
      ["##\u00a0"],
    );
    const mdNbspRef = await outlineFile("r15-nbsp-ref.md", {
      source: "[x]: <a>\u00a0\nTitle\n===\n",
    });
    assert.deepEqual(
      mdNbspRef.entries.map((e) => e.name),
      ["[x]: <a>\u00a0 Title"],
    );
    assert.equal(mdNbspRef.entries[0].startLine, 1);
  });

  it("formats default-length hash anchors", () => {
    assert.equal(computeLineHash(1, "abc").length, 4);
    assert.equal(formatAnchoredLine(1, "abc"), `1#${computeLineHash(1, "abc", 4)}§abc`);
  });

  it("extracts JavaScript shorthand exports and hoisted objects", async () => {
    const jsShorthandDefault = await outlineFile("r16-short-default.js", {
      source: "const a = 1;\nexport default { a, save() {} };\n",
    });
    assert.ok(jsShorthandDefault.entries.some((e) => e.qualifiedName === "default.save"));

    const jsParenHoistObj = await outlineFile("r16-paren-hoist.js", {
      source: "if (1) { var W = ({ run() {} }); }\n",
    });
    assert.deepEqual(
      jsParenHoistObj.entries.map((e) => e.qualifiedName),
      ["W", "W.run"],
    );

    const jsHoistDoc = await outlineFile("r16-hoist-doc.js", {
      source: "if (1) {\n// init entry\nvar init = () => 3;\n}\n",
    });
    assert.equal(jsHoistDoc.entries[0]?.docStartLine, 2);
  });

  it("extracts C++ template and commented operator names", async () => {
    const cppUnsignedLong = await outlineFile("r16-ulong.cpp", {
      source:
        "template<typename T> struct C { void f(); };\ntemplate<> void C<unsigned long>::f() {}\n",
    });
    assert.ok(cppUnsignedLong.entries.some((e) => e.qualifiedName === "C<unsigned long>::f"));

    const cppCommentOp = await outlineFile("r16-comment-op.cpp", {
      source: "struct X { X operator /* hi */ +(int); };\n",
    });
    assert.ok(cppCommentOp.entries.some((e) => e.qualifiedName === "X::operator+"));
  });

  it("handles Markdown blockquote tabs and nonbreaking spaces", async () => {
    const mdBqTabHead = await outlineFile("r16-bq-tab.md", { source: "> \t# x\n" });
    assert.deepEqual(
      mdBqTabHead.entries.map((e) => e.name),
      ["x"],
    );
    const mdBqTabFence = await outlineFile("r16-bq-tab-fence.md", {
      source: "> \t```\n> # inside\n> \t```\n",
    });
    assert.deepEqual(mdBqTabFence.entries, []);

    const mdNbspHtml = await outlineFile("r16-nbsp-html.md", { source: "<x\u00a0a>\n# Visible\n" });
    assert.deepEqual(
      mdNbspHtml.entries.map((e) => e.name),
      ["Visible"],
    );
  });

  it("resolves exact Markdown operator headings", async () => {
    const mdOpSlice = await readSlice("r16-md-op.md", {
      source: "# operator +\n\n# operator+\n",
      symbols: ["operator+"],
    });
    assert.deepEqual(
      mdOpSlice.resolvedRanges.map(({ start, end }) => ({ start, end })),
      [{ start: 3, end: 3 }],
    );
  });

  it("resolves deeply nested TypeScript namespaces", async () => {
    const deepNsSrc =
      "namespace A { namespace B { namespace C { namespace D { namespace E { namespace F { namespace G {\n  export function run() {}\n}}}}}}}\n";
    const deepSlice = await readSlice("r16-deep.ts", {
      source: deepNsSrc,
      symbols: ["A.B.C.D.E.F.G.run"],
    });
    assert.deepEqual(
      deepSlice.resolvedRanges.map(({ start, end }) => ({ start, end })),
      [{ start: 2, end: 2 }],
    );
  });

  it("ignores trailing block opener comments as documentation", async () => {
    const jsTrailOpener = await outlineFile("r17-trail.js", {
      source: "if (!init) { // initialize\n  var init = () => 3;\n}\n",
    });
    assert.equal(jsTrailOpener.entries[0]?.docStartLine, undefined);
  });

  it("handles nested blockquote fences with tabs", async () => {
    const mdNestedTabFence = await outlineFile("r17-nested-tab-fence.md", {
      source: "> \t> ```\n> \t> # inside\n> \t> ```\n",
    });
    assert.deepEqual(mdNestedTabFence.entries, []);
  });

  it("normalizes spaced TypeScript and C# namespaces", async () => {
    const tsSpacedNs = await outlineFile("r17-spaced.ts", {
      source: "namespace A . B { export function run() {} }\n",
    });
    assert.deepEqual(
      tsSpacedNs.entries.map((e) => e.qualifiedName),
      ["A.B", "A.B.run"],
    );
    const csSpacedNs = await outlineFile("r17-spaced.cs", {
      source: "namespace A . B { class C { void Run() {} } }\n",
    });
    assert.ok(csSpacedNs.entries.some((e) => e.qualifiedName === "A.B.C.Run"));
  });

  it("attaches documentation to grouped Go constants", async () => {
    const goGroupedConst = await outlineFile("r17-go-const.go", {
      source: "package p\nconst (\n  // Score first\n  Score = 1\n  Other = 2\n)\n",
    });
    assert.equal(goGroupedConst.entries.find((e) => e.name === "Score")?.docStartLine, 3);
  });

  it("resolves deep namespaces with a shared depth limit", async () => {
    const ns34 = `${Array.from({ length: 34 }, (_, i) => `namespace N${i} {`).join(" ")}\nexport function run() {}\n${"}".repeat(34)}\n`;
    const out34 = await outlineFile("r17-ns34.ts", { source: ns34, maxDepth: 40 });
    const deepName = out34.entries[out34.entries.length - 1]?.qualifiedName;
    assert.ok(deepName?.endsWith("N33.run"));
    const slice34 = await readSlice("r17-ns34.ts", { source: ns34, symbols: [deepName] });
    assert.equal(slice34.resolvedRanges.length, 1);
  });

  it("attaches documentation to Go constants and interface methods", async () => {
    const goOneSpec = await outlineFile("r18-one-spec.go", {
      source:
        "package p\nconst (\n  // Score first\n  Score = 1\n)\ntype I interface {\n  // Run returns zero\n  Run() int\n}\n",
    });
    const scoreEntry = goOneSpec.entries.find((e) => e.name === "Score");
    assert.equal(scoreEntry?.startLine, 4);
    assert.equal(scoreEntry?.docStartLine, 3);
    assert.equal(goOneSpec.entries.find((e) => e.qualifiedName === "I.Run")?.docStartLine, 7);
  });

  it("attaches documentation to the first Python method", async () => {
    const pyFirstMethod = await outlineFile("r18-py-doc.py", {
      source: "class C:\n    # run docs\n    def run(self): pass\n",
    });
    assert.equal(pyFirstMethod.entries.find((e) => e.qualifiedName === "C.run")?.docStartLine, 2);
  });

  it("rejects partial dotted Markdown symbol names", async () => {
    const mdDotMiss = await readSlice("r18-md-dot.md", {
      source: "# Root.A.B\n",
      symbols: ["A.B"],
    });
    assert.deepEqual(mdDotMiss.resolvedRanges, []);
    assert.deepEqual(mdDotMiss.missingSymbols, ["A.B"]);
  });

  it("handles Unicode link reference labels", async () => {
    const mdEmojiRef = await outlineFile("r18-emoji-ref.md", {
      source: `[${"😀".repeat(500)}]: /a\nTitle\n---\n`,
    });
    assert.deepEqual(
      mdEmojiRef.entries.map((e) => [e.name, e.startLine]),
      [["Title", 2]],
    );
  });

  it("resolves spaced C++ new operators", async () => {
    const cppNewSpace = await readSlice("r18-new-space.cpp", {
      source: "struct X { void* operator new [](unsigned long); };\n",
      symbols: ["operator new[]"],
    });
    assert.equal(cppNewSpace.resolvedRanges.length, 1);
  });

  it("normalizes spaced Rust impl paths", async () => {
    const rsSpacedImpl = await outlineFile("r18-rust-impl.rs", {
      source: "struct Foo;\nimpl crate :: Foo { fn run() {} }\n",
    });
    assert.ok(rsSpacedImpl.entries.some((e) => e.qualifiedName === "crate::Foo::run"));
  });

  it("normalizes spaced C# explicit interface names", async () => {
    const csSpacedExplicit = await outlineFile("r18-cs-explicit.cs", {
      source: "namespace N { interface I { void M(); } }\nclass C : N.I { void N . I.M() {} }\n",
    });
    assert.ok(csSpacedExplicit.entries.some((e) => e.qualifiedName === "C.N.I.M"));
  });

  it("keeps Python method documentation on its own method", async () => {
    const pyTwoMethods = await outlineFile("r19-py-two.py", {
      source:
        "class C:\n    # init docs\n    def init(self):\n        return self.run()\n    def run(self): pass\n",
    });
    assert.equal(pyTwoMethods.entries.find((e) => e.qualifiedName === "C.init")?.docStartLine, 2);
    assert.equal(
      pyTwoMethods.entries.find((e) => e.qualifiedName === "C.run")?.docStartLine,
      undefined,
    );
  });

  it("handles comments and line breaks in Rust impl paths", async () => {
    const rsCommentPath = await outlineFile("r19-rs-comment.rs", {
      source: "struct Foo;\nimpl crate /* docs */ :: Foo { fn run() {} }\n",
    });
    assert.ok(rsCommentPath.entries.some((e) => e.qualifiedName === "crate::Foo::run"));

    const rsSplitImpl = await outlineFile("r19-rs-split.rs", {
      source: "struct Foo;\nimpl crate ::\n  Foo {\n}\n",
    });
    assert.equal(rsSplitImpl.entries.find((e) => e.qualifiedName === "crate::Foo")?.nameLine, 3);
  });

  it("extracts C# verbatim method names", async () => {
    const csVerbatim = await outlineFile("r19-cs-verbatim.cs", {
      source: "class C {\n  public void @Work() {}\n  void Call() { Work(); }\n}\n",
    });
    assert.ok(
      csVerbatim.entries.some((e) => e.qualifiedName === "C.Work" && e.signature.includes("@Work")),
    );
  });

  it("handles empty Markdown lists and nonbreaking-space labels", async () => {
    const mdEmptyList = await outlineFile("r19-empty-list.md", { source: "-\n\n    # H\n" });
    assert.deepEqual(mdEmptyList.entries, []);

    const mdNbspLabel = await outlineFile("r19-nbsp-label.md", {
      source: "[\u00a0]: /u\nH\n---\n",
    });
    assert.deepEqual(
      mdNbspLabel.entries.map((e) => [e.name, e.startLine]),
      [["[\u00a0]: /u H", 1]],
    );
  });

  it("reports the remaining budget for a giant line", async () => {
    const giantSlice = await readSlice("x.txt", {
      source: "x".repeat(31980),
      wholeFile: true,
      maxBytes: 32000,
    });
    assert.equal(giantSlice.truncated, true);
    assert.ok(
      giantSlice.text.includes("remaining in 32000-byte budget"),
      `expected truthful remaining note:\n${giantSlice.text}`,
    );
  });

  it("resolves C++ conversion operators with pointer spacing", async () => {
    const cppConvPtr = await readSlice("r20-conv-ptr.cpp", {
      source: "struct X { operator int *() const; };\n",
      symbols: ["operator int*"],
    });
    assert.deepEqual(cppConvPtr.missingSymbols, []);
  });

  it("resolves C# verbatim owners", async () => {
    const csVerbOwner = await readSlice("r20-cs-owner.cs", {
      source: "class @C { void M() {} }\n",
      symbols: ["C.M"],
    });
    assert.deepEqual(csVerbOwner.missingSymbols, []);
  });

  it("resolves Rust raw identifiers", async () => {
    const rsRawId = await readSlice("r20-rs-raw.rs", {
      source: "fn r#run() {}\nfn caller() { run(); }\n",
      symbols: ["run"],
    });
    assert.deepEqual(rsRawId.missingSymbols, []);
  });

  it("resolves multiline C++ nested namespaces", async () => {
    const cppNestedNs = await readSlice("r20-cpp-ns.cpp", {
      source: "namespace A::\nB { struct X {}; }\n",
      symbols: ["A::B", "A::B::X"],
    });
    assert.deepEqual(cppNestedNs.missingSymbols, []);
  });

  it("handles nested empty Markdown lists and BOM link labels", async () => {
    const mdNestedEmptyList = await outlineFile("r20-md-nested-empty.md", {
      source: "-\n  -\n\n    # H\n",
    });
    assert.deepEqual(
      mdNestedEmptyList.entries.map((e) => e.name),
      ["H"],
    );

    const mdBomLabel = await outlineFile("r20-md-bom-label.md", {
      source: "[\ufeff]: /u\nH\n---\n",
    });
    assert.deepEqual(
      mdBomLabel.entries.map((e) => [e.name, e.startLine]),
      [["H", 2]],
    );
  });

  it("reports formatted length when truncating an anchored giant line", async () => {
    const anchoredGiant = await readSlice("x.txt", {
      source: "x".repeat(31945),
      wholeFile: true,
      anchors: true,
      maxBytes: 32000,
    });
    assert.equal(anchoredGiant.truncated, true);
    assert.ok(
      anchoredGiant.text.includes("formatted, exceeds"),
      `expected formatted-length note:\n${anchoredGiant.text}`,
    );
  });

  it("resolves C# escaped destructors", async () => {
    const csDtorSlice = await readSlice("r21-cs-dtor.cs", {
      source: "class @C { ~@C() {} }\n",
      symbols: ["C.~C"],
    });
    assert.deepEqual(csDtorSlice.missingSymbols, []);
    assert.ok(csDtorSlice.text.includes("~@C()"));
  });

  it("handles an indented second Markdown link definition", async () => {
    const mdIndentedSecondLinkDef = await outlineFile("r21-md-indented-linkdef.md", {
      source: "[a]: /u\n    [b]: /v\nH\n---\n",
    });
    assert.deepEqual(
      mdIndentedSecondLinkDef.entries.map((e) => [e.name, e.startLine]),
      [["H", 3]],
    );
  });

  it("preserves the first line with a compact truncation notice", async () => {
    const compactNoticeSlice = await readSlice("a", {
      source: `${"x".repeat(31940)}\n${"y".repeat(90)}`,
      wholeFile: true,
      maxBytes: 32000,
    });
    assert.equal(compactNoticeSlice.truncated, true);
    assert.ok(
      compactNoticeSlice.text.includes("x".repeat(31940)),
      "must preserve L1 instead of popping for verbose note",
    );
    assert.ok(
      compactNoticeSlice.text.includes("[... truncated at L2]"),
      `expected compact L2 note:\n${compactNoticeSlice.text.slice(-100)}`,
    );
  });
});

describe("readSlice", () => {
  it("reads multiple disjoint symbols and ranges in one call with exact hashline anchors", async () => {
    const src = [
      "export function alpha() {",
      "  return 1;",
      "}",
      "// filler",
      "export function beta() {",
      "  return 2;",
      "}",
    ].join("\n");
    const plain = await readSlice("sample.ts", {
      source: src,
      symbols: ["alpha"],
      ranges: [{ start: 5, end: 7 }],
      anchors: false,
    });
    assert.equal(plain.resolvedRanges.length, 2);
    const plainLines = plain.text.split("\n");
    assert.ok(plainLines.includes("export function alpha() {"));
    assert.ok(plainLines.includes("  return 2;"));

    const anchored = await readSlice("sample.ts", {
      source: src,
      symbols: ["beta"],
      anchors: true,
      hashLen: 2,
    });
    const expectedHash = computeLineHash(5, "export function beta() {", 2);
    assert.ok(anchored.text.split("\n").includes(`5#${expectedHash}§export function beta() {`));
  });

  it("matches pi-hashline-edit golden anchor vectors verbatim on LF, CRLF, UTF-8 BOM, and standalone CR", async (t) => {
    // Hashes come from Hashline's createAnchorFormatter().row(); use the § separator for these rows.
    const lfRes = await readSlice("lf.ts", {
      source: "export function alpha() {\n  return 1;\n}\n",
      ranges: [{ start: 1, end: 1 }],
      anchors: true,
      hashLen: 4,
    });
    assert.ok(lfRes.text.split("\n").includes("1#RSCJ§export function alpha() {"));

    const dir = mkdtempSync(join(tmpdir(), "pi-slice-bom-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "bom.ts");
    writeFileSync(path, "\uFEFFexport function first() {\r\n  return 1;\r\n}\r\n");
    const res = await readSlice(path, {
      ranges: [{ start: 1, end: 3 }],
      anchors: true,
      hashLen: 2,
    });
    assert.equal(res.plan.lines.length, 3);
    assert.deepEqual(res.text.split("\n").slice(2), [
      "1#WK§\uFEFFexport function first() {",
      "2#WD§  return 1;",
      "3#SZ§}",
    ]);

    const crRes = await readSlice("cr.txt", {
      source: "line1\nmid\rcr\n",
      ranges: [{ start: 2, end: 2 }],
      anchors: true,
      hashLen: 4,
    });
    assert.ok(crRes.text.split("\n").includes("2#XME1§mid␍cr"));
  });

  it("matches the Unicode check value and preserves separator characters in source content", async () => {
    for (const [source, row] of [
      ["é🙂", "1#R2BJ§é🙂"],
      ["keep § and │ here", "1#1BVD§keep § and │ here"],
    ]) {
      const result = await readSlice("sample.txt", {
        source,
        wholeFile: true,
        anchors: true,
        hashLen: 4,
      });
      assert.ok(result.text.split("\n").includes(row), result.text);
    }
  });

  it("accepts hash lengths 2 and 8", async () => {
    const options = { source: "abc", wholeFile: true, anchors: true } as const;
    for (const hashLen of [2, 8]) {
      const result = await readSlice("sample.txt", { ...options, hashLen });
      assert.match(result.text, new RegExp(`^1#[0-9A-HJKMNP-TV-Z]{${hashLen}}§abc$`, "m"));
    }
  });

  it("rejects reversed ranges, past-EOF ranges, and empty symbol/range requests with actionable errors", async () => {
    await assert.rejects(
      () => readSlice("sample.ts", { source: "a\nb\n", ranges: [{ start: 5, end: 2 }] }),
      /reversed|start.*end/i,
    );
    await assert.rejects(
      () => readSlice("sample.ts", { source: "a\nb\n", ranges: [{ start: 100, end: 120 }] }),
      /OFFSET_PAST_END/i,
    );
    await assert.rejects(() => readSlice("sample.ts", { source: "a\nb\n" }), /symbols.*ranges/i);
  });

  it("disambiguates duplicate method names via qualified names", async () => {
    const src = [
      "export function f() { return 0; }",
      "class Alpha { f() { return 1; } getValue() { return 1; } }",
      "class Beta { f() { return 2; } getValue() { return 2; } }",
    ].join("\n");
    // Unqualified `f` must return ALL matches (top-level + Alpha.f + Beta.f), while `Alpha.f` narrows to one.
    const allF = await readSlice("dup.ts", { source: src, symbols: ["f"] });
    assert.ok(allF.text.includes("return 0;"));
    assert.ok(allF.text.includes("return 1;"));
    assert.ok(allF.text.includes("return 2;"));

    const onlyAlpha = await readSlice("dup.ts", { source: src, symbols: ["Alpha.f"] });
    assert.equal(onlyAlpha.resolvedRanges.length, 1);
    assert.ok(onlyAlpha.text.includes("return 1;"));
    assert.ok(!onlyAlpha.text.includes("return 0;"));
    assert.ok(!onlyAlpha.text.includes("return 2;"));

    const res = await readSlice("dup.ts", { source: src, symbols: ["Alpha.getValue"] });
    assert.equal(res.resolvedRanges.length, 1);
    assert.ok(res.text.includes("return 1;"));
    assert.ok(!res.text.includes("return 2;"));
  });

  it("bounds previews and missing symbols for giant lines", async () => {
    const src = [
      "export function f() { return 0; }",
      "class Alpha { f() { return 1; } getValue() { return 1; } }",
      "class Beta { f() { return 2; } getValue() { return 2; } }",
    ].join("\n");
    const giant = "x".repeat(33_000);
    const bounded = await readSlice("giant.txt", {
      source: giant,
      ranges: [{ start: 1, end: 1 }],
      maxBytes: 1000,
    });
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.text.includes("xxx"));
    assert.ok(bounded.text.includes("single line L1 is 33000 bytes"));

    // Large missingSymbols list must obey maxBytes strictly even when combined with a giant single line.
    const longMissing = Array.from(
      { length: 32 },
      (_, i) => `MissingSymbol_${i}_${"Z".repeat(200)}`,
    );
    const missingRes = await readSlice("dup.ts", {
      source: src,
      symbols: longMissing,
      maxBytes: 600,
    });
    assert.equal(missingRes.truncated, true);
    assert.ok(
      utf8Bytes(missingRes.text) <= 600,
      `expected <= 600 bytes, got ${utf8Bytes(missingRes.text)}`,
    );
    assert.ok(missingRes.text.includes("missing symbols:"));

    const combinedRes = await readSlice("giant.txt", {
      source: giant,
      ranges: [{ start: 1, end: 1 }],
      symbols: longMissing,
      maxBytes: 600,
    });
    assert.equal(combinedRes.truncated, true);
    assert.ok(
      utf8Bytes(combinedRes.text) <= 600,
      `expected <= 600 bytes, got ${utf8Bytes(combinedRes.text)}`,
    );

    // Tight maxBytes must never exceed budget even on headers, and popped lines must report exact resume line.
    const tiny = await readSlice("x", { source: "y", wholeFile: true, maxBytes: 10 });
    assert.equal(tiny.truncated, true);
    assert.ok(utf8Bytes(tiny.text) <= 10);

    const hundred = Array.from({ length: 100 }, (_, i) => String(i + 1).padStart(4, "0")).join(
      "\n",
    );
    const popped = await readSlice("x", {
      source: hundred,
      ranges: [{ start: 1, end: 100 }],
      maxBytes: 160,
    });
    assert.equal(popped.truncated, true);
    assert.ok(utf8Bytes(popped.text) <= 160);
    const visibleNums = popped.text
      .split("\n")
      .filter((l) => /^\d{4}$/.test(l))
      .map((l) => Number(l));
    const lastVisible = visibleNums[visibleNums.length - 1];
    assert.ok(
      popped.text.includes(`truncated at L${lastVisible + 1}`),
      `expected resume at L${lastVisible + 1} in:\n${popped.text}`,
    );

    // Giant 35,000-char Markdown heading requested by symbol must bound the header label and still emit preview + recovery hint.
    const hugeHeading = "z".repeat(35_000);
    const hugeMd = `# ${hugeHeading}\nbody\n`;
    const hugeSlice = await readSlice("huge.md", {
      source: hugeMd,
      symbols: [hugeHeading],
      maxBytes: 4000,
    });
    assert.equal(hugeSlice.truncated, true);
    assert.ok(
      utf8Bytes(hugeSlice.text) <= 4000,
      `expected <= 4000 bytes, got ${utf8Bytes(hugeSlice.text)}`,
    );
    assert.ok(hugeSlice.text.includes("# zzz"), "expected bounded preview of giant heading line");
    assert.ok(hugeSlice.text.includes("single line L1 is 35002 bytes"), "expected recovery hint");

    // Multi-range budget truncation between slices must emit a truthful textual resume note.
    const twoSliceSrc = `${"x".repeat(100)}\n\nlast\n`;
    const twoSlice = await readSlice("f", {
      source: twoSliceSrc,
      ranges: [
        { start: 1, end: 1 },
        { start: 3, end: 3 },
      ],
      maxBytes: 137,
    });
    assert.equal(twoSlice.truncated, true);
    assert.ok(utf8Bytes(twoSlice.text) <= 137);
    assert.ok(
      /truncated (?:at|before) L[13]/.test(twoSlice.text),
      `expected textual resume point:\n${twoSlice.text}`,
    );
  });
});

it("keeps complete CJK outline rows within a tight byte budget and preserves the ASCII result", async () => {
  const maxBytes = 320;
  const source = Array.from({ length: 10 }, (_, i) => `# ${i + 1} ${"中文".repeat(8)}`).join("\n");
  const outline = await outlineFile("sample.md", { source });
  const full = formatOutline(outline);
  const text = formatOutline(outline, { maxBytes });
  assert.ok(utf8Bytes(text) <= maxBytes);
  const rows = text.split("\n");
  const shown = rows.length - 2;
  assert.ok(shown > 0 && shown < outline.entries.length);
  assert.deepEqual(rows.slice(0, -1), full.split("\n").slice(0, shown + 1));
  assert.equal(
    rows.at(-1),
    `[... ${outline.entries.length - shown} symbols omitted by ${maxBytes}-byte budget; pass filter to narrow]`,
  );

  const ascii = await outlineFile("sample.md", { source: source.replaceAll("中文", "ab") });
  const asciiFull = formatOutline(ascii);
  assert.ok(utf8Bytes(asciiFull) <= maxBytes);
  assert.equal(formatOutline(ascii, { maxBytes }), asciiFull);
});
