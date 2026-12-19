import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionToolContext,
  highlightCode,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { theme } from "../../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { CR_DISPLAY_NOTE } from "../../core/anchor-format.ts";
import registerCodeMap from "../../index.ts";

initTheme("dark");

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-code-map-card-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const tools = new Map<string, RegisteredTool>();
  const pi: Pick<ExtensionAPI, "registerTool" | "on"> = {
    registerTool(tool) {
      tools.set(tool.name, tool as RegisteredTool);
    },
    on() {
      return () => {};
    },
  };
  // The adapter's registration and execution use only these host methods and cwd.
  registerCodeMap(pi as ExtensionAPI);

  function renderContext(name: string, args: Record<string, unknown>) {
    return {
      args,
      cwd,
      toolCallId: name,
      expanded: false,
      isPartial: true,
      isError: false,
      argsComplete: false,
      executionStarted: false,
      showImages: false,
      durationMs: undefined,
      outputPad: 1,
      lastComponent: undefined,
      state: {},
      keyText: () => "",
      keyHint: (id: string, label: string) => {
        assert.equal(id, "app.tools.expand");
        return `Ctrl+E ${label}`;
      },
      invalidate() {},
    };
  }

  return {
    write(path: string, source: string) {
      const abs = join(cwd, path);
      writeFileSync(abs, source);
      return abs;
    },
    renderTitle(name: string, args: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool?.renderCall);
      return tool.renderCall(args, theme, renderContext(name, args)).render(120).map(plain);
    },
    async call(name: string, args: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool?.renderCall && tool.renderResult);
      const result = await tool.execute(name, args, undefined, undefined, {
        cwd,
        isProjectTrusted: () => false,
      } as ExtensionToolContext);
      const payload = result.content[0];
      assert.equal(payload?.type, "text");
      return {
        text: payload.text,
        render(expanded: boolean, displayed = result) {
          const options = { expanded, isPartial: false };
          const context = {
            ...renderContext(name, args),
            ...options,
            isError: displayed.isError === true,
            argsComplete: true,
            executionStarted: true,
          };
          const call = tool.renderCall!(args, theme, context).render(120);
          const body = tool.renderResult!(displayed, options, theme, context).render(120);
          return {
            call: call.map(plain),
            body: body.map(plain),
            styled: body,
          };
        },
        result,
      };
    },
  };
}

function plain(line: string): string {
  return stripVTControlCharacters(line).trimEnd();
}

it("renders usable title fields while tool arguments are still streaming", (t) => {
  const { renderTitle } = fixture(t);
  const cases = [
    ["read_slice", '{"files":{', "read_slice"],
    ["read_slice", '{"files":[null,{"path":"demo.ts"},{"path":7},"loose.ts"', "read_slice demo.ts"],
    ["read_slice", '{"files":[{"path":"demo.ts"},{"path":"lib', "read_slice demo.ts lib"],
    ["read_slice", '{"path":"demo.ts","files":[{}', "read_slice demo.ts"],
    ["outline", '{"paths":{"path":"demo.ts"', "outline"],
    ["outline", '{"paths":[21,"demo.ts",null,"lib.ts"', "outline demo.ts lib.ts"],
    ["locate", '{"queries":[null,"report",{},"value",""],"path":9', "locate report | value"],
    ["locate", '{"queries":["report"],"path":"src', "locate report in src"],
  ] as const;
  for (const [name, partial, title] of cases) {
    assert.deepEqual(renderTitle(name, parseStreamingJson(partial)), [title], partial);
  }
});

it("renders numbered source rows for a file URI with an inherited extension name", async (t) => {
  const { write, call } = fixture(t);
  const url = pathToFileURL(write("demo.ts", "function demo() {\n  return 42;\n}\n"));
  url.hash = ".constructor";
  const slice = await call("read_slice", {
    path: url.href,
    ranges: [{ start: 2, end: 2 }],
    anchors: true,
  });
  assert.match(slice.text, /^2#[0-9A-HJKMNP-TV-Z]+§ {2}return 42;$/m);
  assert.ok(slice.render(true).body.includes("   2: › return 42;"));
});

it("renders anchored and plain slices alike, with syntax highlighting reset between ranges", async (t) => {
  const { write, call } = fixture(t);
  write(
    "demo.ts",
    [
      "function demo() {",
      "\t/* comment starts",
      "\t--- L90-L91 ---",
      "\t   comment continues",
      "",
      "\t*/",
      "\tconst value = 1;",
      "\t\tconsole.log(value);",
      "\treturn value;",
      "}",
    ].join("\n"),
  );
  const args = {
    path: "demo.ts",
    ranges: [
      { start: 2, end: 5 },
      { start: 7, end: 9 },
    ],
  };
  const unanchored = await call("read_slice", { ...args, anchors: false });
  const anchored = await call("read_slice", { ...args, anchors: true });
  assert.match(unanchored.text, /^\t--- L90-L91 ---$/m);
  assert.match(anchored.text, /^3#[0-9A-HJKMNP-TV-Z]+§\t--- L90-L91 ---$/m);

  const expanded = unanchored.render(true, structuredClone(unanchored.result));
  assert.deepEqual(expanded.body, [
    "demo.ts · 10 lines (2 slices)",
    "--- L2-L5 ---",
    "   2: › /* comment starts",
    "   3: › --- L90-L91 ---",
    "   4: ›    comment continues",
    "   5: ›",
    "--- L7-L9 ---",
    "   7: › const value = 1;",
    "   8: ›    console.log(value);",
    "   9: › return value;",
  ]);
  assert.deepEqual(anchored.render(true).styled, expanded.styled);
  assert.deepEqual(unanchored.render(false).call, ["read_slice demo.ts"]);
  assert.deepEqual(unanchored.render(false).body, []);

  const comment = highlightCode(
    "/* comment starts\n--- L90-L91 ---\n   comment continues",
    "typescript",
  );
  const code = highlightCode(
    "const value = 1;\n   console.log(value);\nreturn value;",
    "typescript",
  );
  assert.ok(
    expanded.styled[3].includes(comment[1]),
    "the second line is still part of the comment",
  );
  assert.ok(expanded.styled[7].includes(code[0]), "a later range starts a fresh highlighting run");
});

it("aligns file groups and keeps literal separators, blank lines, and read errors in a batch", async (t) => {
  const { write, call } = fixture(t);
  write("plain.txt", "\t12#AB§literal\u001b\n\t\tdeeper\n\n");
  write("code.ts", "\n".repeat(100) + "  const total = 2;\n");
  const read = await call("read_slice", {
    files: [
      { path: "missing.txt" },
      { path: "plain.txt" },
      { path: "code.ts", ranges: [{ start: 101, end: 101 }], anchors: true },
    ],
  });
  const body = read.render(true).body;
  assert.match(body[0], /^missing\.txt: PATH_NOT_FOUND: File not found/);
  assert.ok(body.includes(String.raw`     1: › 12#AB§literal\u001b`));
  assert.ok(body.includes("     2: ›    deeper"));
  assert.ok(body.includes("     3: ›"));
  assert.ok(body.includes("   101: › const total = 2;"));
  assert.match(read.render(false).body[0], /^missing\.txt: PATH_NOT_FOUND: File not found/);
});

it("replays the displayed batch with the right source positions when script slices are longer", async (t) => {
  const { write, call } = fixture(t);
  for (const name of ["left", "right"]) {
    const rows = Array.from(
      { length: 300 },
      (_, i) => name + String(i + 1).padStart(3, "0") + "x".repeat(60),
    );
    write(name + ".txt", rows.join("\n"));
  }
  const batch = await call("read_slice", {
    files: [{ path: "left.txt" }, { path: "right.txt" }],
    anchors: true,
  });
  assert.doesNotMatch(batch.text, /left300|right300/);
  const expanded = batch.render(true, structuredClone(batch.result)).body;
  for (const name of ["left", "right"]) {
    const visible = batch.text.split("\n").filter((line) => line.includes("§" + name));
    assert.ok(visible.length > 0 && visible.length < 300);
    const rows = expanded.filter((line) => line.includes(": " + name));
    assert.equal(rows.length, visible.length);
    for (const [i, row] of rows.entries()) {
      assert.equal(row.trim(), i + 1 + ": " + visible[i].split("§")[1]);
    }
  }
  assert.ok(batch.render(false).body.some((row) => row.includes("1: left001")));
  const rewritten = batch.text.replace("right001", "other001");
  const hooked = { ...batch.result, content: [{ type: "text" as const, text: rewritten }] };
  assert.deepEqual(batch.render(true, hooked).body, rewritten.split("\n"));
});

it("uses source rows only for inline locate bodies and falls back for rewritten or old results", async (t) => {
  const { write, call } = fixture(t);
  write("demo.ts", "namespace Demo {\n  export function rooted() {\n    return 7;\n  }\n}\n");
  const locate = await call("locate", {
    path: "demo.ts",
    queries: ["rooted"],
    include: "defs",
    readDefs: true,
    anchors: true,
  });
  const rendered = locate.render(true);
  assert.deepEqual(rendered.call, ["locate rooted in demo.ts"]);
  assert.ok(rendered.body.includes("=== DEFINITION BODIES ==="));
  assert.match(rendered.body[1], /demo\.ts \[L2-4\]/);
  assert.ok(rendered.body.includes("   2: › export function rooted() {"));
  assert.ok(rendered.body.includes("   3: ›   return 7;"));
  // A tool_result hook can replace the text and keep the original details.
  const rewritten = locate.text.replace("return 7", "return 8");
  const hooked = { ...locate.result, content: [{ type: "text" as const, text: rewritten }] };
  assert.deepEqual(locate.render(true, hooked).body, rewritten.split("\n"));
  const old = { ...locate.result, details: { totalDefs: 1 } };
  assert.deepEqual(locate.render(true, old).body, locate.text.split("\n"));
});

it("shows a compact outline preview and uses Pi's configured expand hint", async (t) => {
  const { write, call } = fixture(t);
  write(
    "demo.ts",
    Array.from({ length: 20 }, (_, i) => `export const value${i} = ${i};`).join("\n"),
  );
  const outline = await call("outline", { paths: ["demo.ts"] });
  const expanded = outline.render(true);
  const collapsed = outline.render(false);
  assert.deepEqual(expanded.call, ["outline demo.ts"]);
  assert.deepEqual(expanded.body, outline.text.split("\n"));
  assert.ok(expanded.styled[0].startsWith(theme.fg("success", "demo.ts")));
  assert.deepEqual(collapsed.body.slice(0, -1), expanded.body.slice(0, 15));
  assert.equal(collapsed.body.at(-1), "... (6 more lines, Ctrl+E to expand)");
});

it("preserves TUI card offsets and strips the anchored header tag when the CR display note is present", async (t) => {
  const { write, call } = fixture(t);
  write("cr-demo.ts", "export function crDemo() {\r\r\n  return 'a\rb';\r\n}\r\n");

  const plainSlice = await call("read_slice", {
    path: "cr-demo.ts",
    ranges: [{ start: 1, end: 3 }],
    anchors: false,
  });
  const anchoredSlice = await call("read_slice", {
    path: "cr-demo.ts",
    ranges: [{ start: 1, end: 3 }],
    anchors: true,
  });
  const plainCard = plainSlice.render(true);
  const anchoredCard = anchoredSlice.render(true);

  assert.deepEqual(plainCard.body, [
    `cr-demo.ts · 3 lines (1 slice)${CR_DISPLAY_NOTE}`,
    "--- L1-L3 ---",
    "   1: export function crDemo() {␍",
    "   2:   return 'a␍b';",
    "   3: }",
  ]);
  assert.deepEqual(anchoredCard.styled, plainCard.styled);

  const located = await call("locate", {
    path: "cr-demo.ts",
    queries: ["crDemo"],
    include: "defs",
    readDefs: true,
    anchors: true,
  });
  const locatedCard = located.render(true);
  assert.ok(locatedCard.body.includes(`cr-demo.ts · 3 lines (1 slice)${CR_DISPLAY_NOTE}`));
  assert.ok(locatedCard.body.includes("   1: export function crDemo() {␍"));
  assert.ok(locatedCard.body.includes("   2:   return 'a␍b';"));
});

it("keeps control characters out of card titles and keeps query and path titles on one line", (t) => {
  const { renderTitle } = fixture(t);
  const unsafe = "a\u202eb\u2028c\u2029d\ne";
  assert.deepEqual(renderTitle("locate", { queries: [unsafe], path: unsafe }), [
    "locate ab c d e in ab c d e",
  ]);
  assert.deepEqual(renderTitle("outline", { paths: [unsafe] }), ["outline ab c d e"]);
  assert.deepEqual(renderTitle("read_slice", { path: unsafe }), ["read_slice ab c d e"]);
  assert.deepEqual(renderTitle("read_slice", { files: [{ path: unsafe }] }), [
    "read_slice ab c d e",
  ]);
});

it("escapes bidi controls and Unicode line separators in card output", async (t) => {
  const { write, call } = fixture(t);
  const unsafe = "a\u202eb\u2028c\u2029d";
  write("unsafe.txt", unsafe);
  const slice = await call("read_slice", {
    path: "unsafe.txt",
    ranges: [{ start: 1, end: 1 }],
  });
  assert.ok(slice.text.includes(unsafe), "the model-facing text is unchanged");
  const escaped = String.raw`a\u202eb\u2028c\u2029d`;
  const expanded = slice.render(true);
  assert.ok(expanded.body.includes(`   1: ${escaped}`));
  assert.doesNotMatch(expanded.styled.join("\n"), /[\u202e\u2028\u2029]/u);

  // A rewritten result has no matching source layout: its fallback renderer must also be safe.
  const rewritten = { ...slice.result, content: [{ type: "text" as const, text: unsafe }] };
  assert.deepEqual(slice.render(true, rewritten).body, [escaped]);
});
