import assert from "node:assert/strict";
import { utf8Bytes } from "../../core/text.ts";
import { it } from "node:test";
import { CR_DISPLAY_NOTE, formatAnchor } from "../../core/anchor-format.ts";
import { planSlices, pagePlan } from "../../core/slice.ts";
import { sliceForTest as readSlice, SLICE_BYTES } from "../../core/code-map.testing.ts";
import { record, setup } from "../tool-fixture.testing.ts";

it("keeps raw characters in merged slices and matches Hashline anchors on every line", async (t) => {
  const { write, run } = setup(t);
  const path = "raw.txt";
  const lines = ["\uFEFF  §#¦  ", "", "  left\rright 😀 ", "--- L1-L3 ---"];
  write(path, lines.join("\r\n") + "\n");
  const ranges = [
    { start: 4, end: 4 },
    { start: 2, end: 3 },
    { start: 1, end: 2 },
  ];
  const plain = await run("read_slice", { path, ranges });
  assert.deepEqual(plain.data, {
    files: [{ path, slices: [{ start: 1, text: lines.join("\n") }] }],
  });
  assert.match(plain.text, /--- L1-L4 ---/);
  assert.match(plain.text, /left␍right/);
  const anchored = await run("read_slice", { path, ranges, anchors: true });
  // Golden values from pi-hashline-edit's computeLineHash with the default length of four.
  const anchors = ["1#58ZX", "2#540D", "3#SJZN", "4#S47P"];
  const rows = lines.map((line, i) => [anchors[i], line]);
  assert.deepEqual(anchored.data, { files: [{ path, slices: [{ lines: rows }] }] });
  for (const [anchor, line] of rows)
    assert.ok(anchored.text.split("\n").includes(anchor + "§" + line.replace("\r", "␍")));
});

it("distinguishes zero lines, a single blank line and missing symbols", async (t) => {
  const { write, run } = setup(t);
  write("empty.txt", "");
  write("blank.txt", "\r\n");
  write("sample.ts", "function found() {}\n");
  const result = await run("read_slice", {
    files: [
      { path: "empty.txt" },
      { path: "blank.txt" },
      { path: "sample.ts", symbols: ["absent"] },
    ],
  });
  assert.equal(result.isError, false);
  assert.match(
    result.text,
    /empty\.txt · 0 lines[\s\S]+blank\.txt · 1 lines?[\s\S]+missing symbols: absent/,
  );
  assert.deepEqual(result.data, {
    files: [
      { path: "empty.txt", slices: [] },
      { path: "blank.txt", slices: [{ start: 1, text: "" }] },
      { path: "sample.ts", slices: [], missingSymbols: ["absent"] },
    ],
  });
});

it("preserves individual overloads and qualified names after adjacent symbol selections merge", async (t) => {
  const { write, run } = setup(t);
  const path = "symbols.ts";
  const text = [
    "function parse(x: number): number;",
    "function parse(x: string): string;",
    "function parse(x: unknown) { return x; }",
    "class A { run() {} }",
    "class B { run() {} }",
  ].join("\n");
  write(path, text);
  const result = await run("read_slice", { path, symbols: ["run", "parse", "absent"] });
  assert.match(result.text, /--- L1-L5 .*parse.*A\.run.*B\.run/);
  assert.deepEqual(result.data, {
    files: [
      {
        path,
        missingSymbols: ["absent"],
        slices: [
          {
            start: 1,
            text,
            symbols: [
              ["parse", 1, 1],
              ["parse", 2, 2],
              ["parse", 3, 3],
              ["A.run", 4, 4],
              ["B.run", 5, 5],
            ],
          },
        ],
      },
    ],
  });
});

it("subtracts requested lines from dependencies without changing their declaration bounds", async (t) => {
  const { write, run } = setup(t);
  const path = "bundle.ts";
  const source = [
    "function check() {",
    "  return true;",
    "}",
    "",
    "function login() { return check(); }",
  ];
  write(path, source.join("\n"));
  const result = await run("read_slice", {
    path,
    bundle: "local",
    symbols: ["login"],
    ranges: [{ start: 1, end: 1 }],
  });
  const [primary, local] = result.text.split("=== LOCAL DEPENDENCIES ===");
  assert.match(primary, /function check[\s\S]+function login/);
  assert.doesNotMatch(local, /function check/);
  assert.match(local, /L2-L3[\s\S]+return true/);
  assert.deepEqual(result.data, {
    files: [
      {
        path,
        slices: [
          { start: 1, text: source[0] },
          { start: 5, text: source[4], symbols: [["login", 5, 5]] },
        ],
        dependencies: [{ start: 2, text: "  return true;\n}", symbols: [["check", 1, 3]] }],
      },
    ],
  });
});

it("resumes only complete requested and dependency lines and keeps later symbol bounds on the first page", async (t) => {
  const { write, run } = setup(t);
  const path = "resume.ts";
  const lines = [
    "function check() { return true; }",
    "",
    "function first() {",
    "  // " + "😀".repeat(5_000),
    "  // " + "x".repeat(18_000),
    "  return check();",
    "}",
    "function second() {}",
  ];
  write(path, lines.join("\n"));
  const ranges = [{ start: 5, end: 8 }];
  const cold = await run("read_slice", { path, ranges, contextLines: 0 });
  const result = await run("read_slice", { path, symbols: ["first", "second"], bundle: "local" });
  assert.ok(utf8Bytes(result.text) <= 32_000 && result.text.isWellFormed());
  assert.match(result.text, /remaining\b[^\n]*5[^\n]*8/i);
  assert.match(result.text, /remainingDependencies[^\n]*1/i);
  assert.deepEqual(result.data, {
    files: [
      {
        path,
        slices: [
          {
            start: 3,
            text: lines.slice(2, 4).join("\n"),
            symbols: [
              ["first", 3, 7],
              ["second", 8, 8],
            ],
          },
        ],
        truncated: true,
        remaining: ranges,
        remainingDependencies: [{ start: 1, end: 1 }],
        pendingSymbols: [["check", 1, 1]],
      },
    ],
  });
  record(result.data);
  assert.ok(Array.isArray(result.data.files));
  const [file] = result.data.files;
  const warm = await run("read_slice", { path, ranges: file.remaining, contextLines: 0 });
  assert.deepEqual(warm.data, cold.data);
  assert.equal(warm.text, cold.text);
  assert.deepEqual(warm.data, {
    files: [{ path, slices: [{ start: 5, text: lines.slice(4).join("\n") }] }],
  });
  const deps = await run("read_slice", {
    path,
    ranges: file.remainingDependencies,
    contextLines: 0,
  });
  assert.deepEqual(deps.data, { files: [{ path, slices: [{ start: 1, text: lines[0] }] }] });
});

it("returns all 33 unread ranges and accepts them back in groups of at most 32", async (t) => {
  const { write, run } = setup(t);
  const path = "many.ts";
  const declarations = Array.from({ length: 32 }, (_, i) => "class C" + i + " { work() {} }");
  const first = "// " + "x".repeat(20_000);
  const second = "// " + "y".repeat(15_000);
  write(path, [first, "", second, "", declarations.join("\n\n")].join("\n"));
  // One symbol selects 32 disjoint definitions. The second explicit range also remains unread.
  const result = await run("read_slice", {
    path,
    symbols: ["work"],
    ranges: [
      { start: 1, end: 1 },
      { start: 3, end: 3 },
    ],
  });
  record(result.data);
  assert.ok(Array.isArray(result.data.files));
  const [file] = result.data.files;
  assert.equal(file.truncated, true);
  assert.deepEqual(file.slices, [{ start: 1, text: first }]);
  const expected = [second, ...declarations];
  assert.deepEqual(
    file.remaining,
    expected.map((_, i) => ({ start: 3 + i * 2, end: 3 + i * 2 })),
  );
  for (let offset = 0; offset < expected.length; offset += 32) {
    const ranges = file.remaining.slice(offset, offset + 32);
    const page = await run("read_slice", { path, ranges, contextLines: 0 });
    assert.deepEqual(page.data, {
      files: [
        {
          path,
          slices: expected
            .slice(offset, offset + 32)
            .map((text, i) => ({ start: 3 + (offset + i) * 2, text })),
        },
      ],
    });
  }
});

it("continues a partial dependency with original line anchors and no primary remainder", async (t) => {
  const { write, run } = setup(t);
  const path = "dep.ts";
  const lines = [
    "function check() {",
    "  // " + "a".repeat(18_000),
    "  // " + "b".repeat(18_000),
    "  return true;",
    "}",
    "",
    "function login() { return check(); }",
  ];
  write(path, lines.join("\n"));
  const result = await run("read_slice", {
    path,
    symbols: ["login"],
    bundle: "local",
    anchors: true,
  });
  assert.match(
    result.text,
    /7#[0-9A-Z]+§function login[\s\S]*LOCAL DEPENDENCIES[\s\S]*1#[0-9A-Z]+§function check/,
  );
  assert.match(result.text, /remainingDependencies[^\n]*3[^\n]*5/i);
  record(result.data);
  assert.ok(Array.isArray(result.data.files));
  const [file] = result.data.files;
  assert.equal(file.truncated, true);
  assert.ok(!("remaining" in file || "lineTooLong" in file));
  assert.deepEqual(file.remainingDependencies, [{ start: 3, end: 5 }]);
  assert.deepEqual(file.dependencies[0].symbols, [["check", 1, 5]]);
  const page = await run("read_slice", {
    path,
    anchors: true,
    ranges: file.remainingDependencies,
    contextLines: 0,
  });
  record(page.data);
  assert.ok(Array.isArray(page.data.files));
  const [rest] = page.data.files[0].slices;
  assert.ok(!("symbols" in rest));
  const rows = [...file.dependencies[0].lines, ...rest.lines];
  assert.deepEqual(
    rows.map(([anchor, content]) => [anchor.split("#")[0], content]),
    lines.slice(0, 5).map((content, i) => [String(i + 1), content]),
  );
});

it("joins plain slices with CRLF only after CR-ending lines, without trailing extra CR, and keeps raw tuples", async (t) => {
  const { write, run } = setup(t);
  const path = "cr-join.txt";
  // Logical lines: ["a\r", "b", "a", "b\r"]
  write(path, "a\r\r\nb\r\na\r\nb\r");

  const firstBlock = await run("read_slice", { path, ranges: [{ start: 1, end: 2 }] });
  const secondBlock = await run("read_slice", { path, ranges: [{ start: 3, end: 4 }] });
  const singleCrEnd = await run("read_slice", { path, ranges: [{ start: 1, end: 1 }] });
  const anchored = await run("read_slice", { path, ranges: [{ start: 1, end: 4 }], anchors: true });

  assert.deepEqual(firstBlock.data, {
    files: [{ path, slices: [{ start: 1, text: "a\r\r\nb" }] }],
  });
  assert.deepEqual(secondBlock.data, { files: [{ path, slices: [{ start: 3, text: "a\nb\r" }] }] });
  assert.deepEqual(singleCrEnd.data, { files: [{ path, slices: [{ start: 1, text: "a\r" }] }] });
  assert.deepEqual("a\r\r\nb\r".split(/\r?\n/), ["a\r", "b\r"]);
  assert.deepEqual(anchored.data, {
    files: [
      {
        path,
        slices: [
          {
            lines: [
              [formatAnchor(1, "a\r"), "a\r"],
              [formatAnchor(2, "b"), "b"],
              [formatAnchor(3, "a"), "a"],
              [formatAnchor(4, "b\r"), "b\r"],
            ],
          },
        ],
      },
    ],
  });
});

it("budgets the extra CR only at actual internal joins and avoids false lineTooLong on exact fit", async (t) => {
  const { write, run } = setup(t);
  const exactLine = "x".repeat(SLICE_BYTES - 3) + "\r";
  assert.equal(utf8Bytes(exactLine.replace("\r", "␍")), SLICE_BYTES);
  write("exact.txt", `${exactLine}\r\ny\r\n`);

  const exactRes = await run("read_slice", { path: "exact.txt", ranges: [{ start: 1, end: 2 }] });
  assert.deepEqual(exactRes.data, {
    files: [
      {
        path: "exact.txt",
        slices: [{ start: 1, text: exactLine }],
        truncated: true,
        remaining: [{ start: 2, end: 2 }],
      },
    ],
  });
  record(exactRes.data);
  assert.ok(Array.isArray(exactRes.data.files) && !("lineTooLong" in exactRes.data.files[0]));

  // When line 1 ends with CR, an internal join with line 2 uses CRLF (2 bytes), so formatted L1 + 1 + L2 === SLICE_BYTES
  // overflows by 1 byte on a contiguous slice, whereas disjoint slices have no internal join and both fit.
  const line1 = "a".repeat(SLICE_BYTES - 5) + "\r"; // 31,998 formatted bytes
  const line2 = "b"; // 31,998 + 2 (\r\n) + 1 = 32,001 > 32,000
  write("join-budget.txt", `${line1}\r\n${line2}\r\n${line2}\r\n`);

  const contiguous = await run("read_slice", {
    path: "join-budget.txt",
    ranges: [{ start: 1, end: 2 }],
  });
  assert.deepEqual(contiguous.data, {
    files: [
      {
        path: "join-budget.txt",
        slices: [{ start: 1, text: line1 }],
        truncated: true,
        remaining: [{ start: 2, end: 2 }],
      },
    ],
  });

  const disjoint = await run("read_slice", {
    path: "join-budget.txt",
    ranges: [
      { start: 1, end: 1 },
      { start: 3, end: 3 },
    ],
  });
  assert.deepEqual(disjoint.data, {
    files: [
      {
        path: "join-budget.txt",
        slices: [
          { start: 1, text: line1 },
          { start: 3, text: line2 },
        ],
      },
    ],
  });

  const smallPlan = await planSlices("small.txt", {
    source: "ab\r\r\nc\r\n",
    ranges: [{ start: 1, end: 2 }],
    anchors: false,
  });
  assert.equal(pagePlan(smallPlan, 7).remaining.length, 1);
  assert.equal(pagePlan(smallPlan, 8).remaining.length, 0);
});

it("adds the header CR note only when visible raw CR is mapped, never on literal U+240D or truncated-away CR", async (t) => {
  const { write, run } = setup(t);
  write("glyph.txt", "literal ␍ symbol only\nsecond line\n");
  const glyphRes = await run("read_slice", {
    path: "glyph.txt",
    ranges: [{ start: 1, end: 2 }],
    anchors: true,
  });
  assert.ok(glyphRes.text.includes("literal ␍ symbol only"));
  assert.ok(
    !glyphRes.text.includes(CR_DISPLAY_NOTE),
    "literal U+240D alone must not trigger CR note",
  );

  write("mapped.txt", "first\rcr\nsecond\n");
  const mappedRes = await run("read_slice", { path: "mapped.txt", ranges: [{ start: 1, end: 2 }] });
  assert.ok(mappedRes.text.split("\n")[0].endsWith(CR_DISPLAY_NOTE));
  assert.ok(mappedRes.text.includes("anchors:true"));
  assert.match(mappedRes.text, /may be CR.*raw/);

  // CR only on L20 truncated out by maxBytes must not emit the note.
  const lateCrSrc = [
    ...Array.from({ length: 19 }, (_, i) => `clean line ${i + 1} ${"x".repeat(20)}`),
    "tail\rcr",
  ].join("\n");
  const cutBeforeCr = await readSlice("late.txt", {
    source: lateCrSrc,
    wholeFile: true,
    maxBytes: 260,
  });
  assert.equal(cutBeforeCr.truncated, true);
  assert.ok(utf8Bytes(cutBeforeCr.text) <= 260);
  assert.ok(!cutBeforeCr.text.includes("␍"));
  assert.ok(!cutBeforeCr.text.includes(CR_DISPLAY_NOTE));

  // Boundary where L1+L2 fit without CR_DISPLAY_NOTE, but adding CR_DISPLAY_NOTE pushes L2 (the only CR line) out.
  const tightSrc = `${"a".repeat(80)}\nb\rc\n`;
  const tightRes = await readSlice("tight.txt", {
    source: tightSrc,
    wholeFile: true,
    maxBytes: 175,
  });
  assert.ok(utf8Bytes(tightRes.text) <= 175);
  assert.equal(tightRes.text.includes(CR_DISPLAY_NOTE), tightRes.text.includes("b␍c"));

  // Giant-line preview budgets CR_DISPLAY_NOTE iff the clamped preview itself contains a mapped raw CR.
  const previewWithCr = await readSlice("giant-cr.txt", {
    source: `a\r${"x".repeat(5000)}`,
    wholeFile: true,
    maxBytes: 400,
  });
  assert.ok(utf8Bytes(previewWithCr.text) <= 400);
  assert.ok(previewWithCr.text.includes("[preview] a␍"));
  assert.ok(previewWithCr.text.split("\n")[0].endsWith(CR_DISPLAY_NOTE));

  const maxBytes = 400;
  const previewManyCr = await readSlice("giant-many-cr.txt", {
    source: "a\r".repeat(5000),
    wholeFile: true,
    maxBytes,
  });
  assert.equal(previewManyCr.truncated, true);
  assert.ok(utf8Bytes(previewManyCr.text) <= maxBytes);
  assert.deepEqual(previewManyCr.shownRanges, []);
  assert.equal(previewManyCr.text.includes(CR_DISPLAY_NOTE), previewManyCr.text.includes("␍"));

  const previewPastCr = await readSlice("giant-tail-cr.txt", {
    source: `${"x".repeat(5000)}\rz`,
    wholeFile: true,
    maxBytes: 400,
  });
  assert.ok(utf8Bytes(previewPastCr.text) <= 400);
  assert.ok(!previewPastCr.text.includes(CR_DISPLAY_NOTE));
});
