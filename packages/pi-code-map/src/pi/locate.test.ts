import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { checkError, record, setup } from "../../tests/tool-fixture.ts";

it("groups trimmed unique queries in first-seen order and preserves requested empty results", async (t) => {
  const { write, run } = setup(t);
  write("sample.ts", "function go() {}\ngo();\nfunction use() {\ngo();\ngo();\n}\n");
  const { data, text } = await run("locate", { queries: [" \tmissing\n", "go", " ", "missing", "\rgo "] });
  assert.match(text, /=== locate: missing ===[\s\S]+=== locate: go ===/);
  assert.equal(text.match(/=== locate:/g)?.length, 2);
  assert.match(text, /sample\.ts :: \(top-level\)[\s\S]+sample\.ts :: use \[L3-6\]/);
  assert.deepEqual(data, { results: [
    { query: "missing", defs: [], refs: [] },
    {
      query: "go",
      defs: [["sample.ts", ["go", 1, 1, "function", "function go()"]]],
      refs: [
        ["sample.ts", null, [[2, "go();"]]],
        ["sample.ts", ["use", 3, 6, "function"], [[4, "go();"], [5, "go();"]]],
      ],
    },
  ] });
  const empty = await run("locate", { queries: ["absent"], include: "refs" });
  assert.ok(!empty.isError);
  assert.deepEqual(empty.data, { results: [{ query: "absent", refs: [] }] });
});

it("ranks production files first and reports only known omitted definitions and references", async (t) => {
  const { write, run } = setup(t);
  write("a.test.ts", "function same() {}\nsame();");
  write("z.ts", "function same() {}\nsame();\nsame();");
  const defs = await run("locate", { queries: ["same"], include: "defs" });
  const symbol = ["same", 1, 1, "function", "function same()"];
  assert.deepEqual(defs.data, { results: [{ query: "same", defs: [["z.ts", symbol], ["a.test.ts", symbol]] }] });
  const refs = await run("locate", { queries: ["same"], include: "refs", maxRefsPerQuery: 1 });
  assert.match(refs.text, /z\.ts :: \(top-level\)[\s\S]+\+2 more refs/);
  assert.partialDeepStrictEqual(refs.data, {
    results: [{ query: "same", refs: [["z.ts", null, [[2, "same();"]]]], omittedRefs: 2 }],
  });
  write("related.ts", "function sameSuffix() {}");
  const related = await run("locate", { queries: ["same"], include: "defs" });
  assert.partialDeepStrictEqual(related.data, { results: [{ query: "same", omittedDefs: 1 }] });
});

it("disambiguates enclosing overloads on the same source line with their signatures", async (t) => {
  const { write, run } = setup(t);
  const path = "overloads.cpp";
  const line = "void f(int) { work(); } void f(char) { work(); }";
  write(path, "void work();\n" + line);
  const { data, text } = await run("locate", { path, queries: ["work"], include: "refs" });
  assert.match(text, /void f\(int\) \[L2-2\][\s\S]+void f\(char\) \[L2-2\]/);
  assert.deepEqual(data, { results: [{ query: "work", refs: [
    [path, ["f", 2, 2, "function", "void f(int)"], [[2, line]]],
    [path, ["f", 2, 2, "function", "void f(char)"], [[2, line]]],
  ] }] });
});

it("centers both snippets on the live hit at the end of a long line without splitting emoji", async (t) => {
  const { write, run } = setup(t);
  const path = "long.ts";
  write(path, "function wrap() {\n  /* target() " + "😀".repeat(200) + " */ target(42);\n}");
  const { data, text } = await run("locate", { path, queries: ["target"], include: "refs", anchors: true });
  const snippet = text.match(/^\s*L2: (.+)$/m)?.[1];
  assert.ok(snippet && snippet.length <= 140 && snippet.isWellFormed());
  assert.match(snippet, /target\(42\);/);
  assert.doesNotMatch(text, /2#[0-9A-Z]+|target\(\)/);
  assert.deepEqual(data, { results: [{
    query: "target", refs: [[path, ["wrap", 1, 3, "function"], [[2, snippet]]]],
  }] });
});

it("selects a live escaped reference without reusing its declaration or a neighboring caller's hit", async (t) => {
  const { write, run } = setup(t);
  const path = "calls.ts";
  const gap = "x".repeat(180);
  const first = "function target() { /* target " + gap + String.raw` */ t\u0061rget(1); }`;
  const second = "function other() { /* " + gap + " */ target(2); }";
  write(path, first + " " + second);
  const { data, text } = await run("locate", { queries: ["target"], include: "refs" });
  const snippets = [...text.matchAll(/^    L1: (.+)$/gm)].map(match => match[1]);
  assert.equal(snippets.length, 2);
  assert.match(snippets[0], /t\\u0061rget\(1\)/);
  assert.match(snippets[1], /target\(2\)/);
  assert.deepEqual(data, { results: [{ query: "target", refs: [
    [path, ["target", 1, 1, "function"], [[1, snippets[0]]]],
    [path, ["other", 1, 1, "function"], [[1, snippets[1]]]],
  ] }] });
});

it("shares overlapping anchored bodies but gives adjacent declarations separate indices", async (t) => {
  const { write, run } = setup(t);
  const path = "box.ts";
  write(path, "class Box {\n  run() {}\n}\nfunction next() {}");
  const { data, text } = await run("locate", {
    path, queries: ["Box", "Box.run", "next"], include: "defs", readDefs: true, anchors: true,
  });
  assert.equal(text.match(/2#47EV§  run\(\) \{\}/g)?.length, 1);
  assert.deepEqual(data, {
    results: [
      { query: "Box", defs: [[path, ["Box", 1, 3, "class", "class Box"], 0]], omittedDefs: 1 },
      { query: "Box.run", defs: [[path, ["Box.run", 2, 2, "method", "run()", 1], 0]] },
      { query: "next", defs: [[path, ["next", 4, 4, "function", "function next()"], 1]] },
    ],
    bodies: [
      { path, lines: [["1#QK66", "class Box {"], ["2#47EV", "  run() {}"], ["3#FNSZ", "}"]] },
      { path, lines: [["4#NW6X", "function next() {}"]] },
    ],
  });
});

it("keeps only bodies referenced by the budgeted definitions and renumbers later indices", async (t) => {
  const { write, run } = setup(t);
  const path = "long-module-name.ts";
  const count = 420;
  write(path, "function same() {}\n".repeat(count) + "function tail() {}");
  const { data } = await run("locate", { path, queries: ["same", "tail"], include: "defs", readDefs: true });
  record(data);
  assert.ok(Array.isArray(data.results) && Array.isArray(data.bodies));
  const [same, tail] = data.results;
  assert.ok(same.omittedDefs > 0 && same.defs.length > 0);
  assert.equal(same.defs.length + same.omittedDefs, count);
  assert.equal(data.bodies.length, same.defs.length + 1);
  assert.equal(data.omittedBodies, same.omittedDefs);
  assert.equal(data.truncated, true);
  for (const [, [, line], index] of [...same.defs, ...tail.defs]) {
    assert.equal(data.bodies[index].start, line);
  }
  assert.equal(data.bodies[tail.defs[0][2]].text, "function tail() {}");
});

it("marks only the unfinished body when the next adjacent definition runs out of room", async (t) => {
  const { write, run } = setup(t);
  const path = "partial.ts";
  const first = "function small() {}";
  const second = ["function large() {", ...Array.from({ length: 400 }, (_, i) => "  // " + i + "x".repeat(90)), "}"];
  write(path, [first, ...second].join("\n"));
  const { text, data } = await run("locate", { path, queries: ["small", "large"], include: "defs", readDefs: true });
  assert.ok(text.length <= 24_000);
  assert.match(text, /L2-403[\s\S]+(?:truncated|remaining)/i);
  record(data);
  assert.ok(Array.isArray(data.bodies));
  assert.equal(data.bodies.length, 2);
  assert.deepEqual(data.bodies[0], { path, start: 1, text: first });
  const partial = data.bodies[1];
  assert.equal(partial.truncated, true);
  assert.equal(partial.start, 2);
  const count = partial.text.split("\n").length;
  assert.ok(count > 1 && count < second.length);
  assert.equal(partial.text, second.slice(0, count).join("\n"));
  assert.deepEqual(data.results, [
    { query: "small", defs: [[path, ["small", 1, 1, "function", "function small()"], 0]] },
    { query: "large", defs: [[path, ["large", 2, 403, "function", "function large()"], 1]] },
  ]);
  assert.equal(data.truncated, true);
  assert.ok(!("omittedBodies" in data));
});

it("does not index or anchor a body with only a preview", async (t) => {
  const { write, run } = setup(t);
  const path = "huge.ts";
  write(path, "function huge() { /* " + "😀".repeat(18_000) + " */ }");
  const { data, text } = await run("locate", { path, queries: ["huge"], include: "defs", readDefs: true, anchors: true });
  assert.ok(text.length <= 24_000 && text.isWellFormed());
  assert.doesNotMatch(text, /1#[0-9A-Z]+/);
  assert.match(text, /omitted|not shown/i);
  record(data);
  assert.deepEqual(data.results, [{ query: "huge", defs: [[path, ["huge", 1, 1, "function", "function huge()"]]] }]);
  assert.deepEqual(data.bodies ?? [], []);
  assert.equal(data.omittedBodies, 1);
  assert.equal(data.truncated, true);
});

it("keeps the same path and line from different search passes in separate snapshots", async (t) => {
  const bundled = join(homedir(), ".pi", "agent", "bin", process.platform === "win32" ? "rg.exe" : "rg");
  if (!["rg", bundled].some(bin => childProcess.spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0)) {
    return t.skip("requires ripgrep to change the file between scans");
  }
  const { write, run } = setup(t);
  const path = "changed.ts";
  const before = "function original() {}";
  const after = "function replacement() {}";
  write(path, before);
  // A scoped lookup retries unresolved queries without ignore rules. Change the source at that boundary.
  const spawn = childProcess.spawn;
  const probe = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    if (args[1]?.includes("--no-ignore")) write(path, after);
    return spawn(...args);
  });
  syncBuiltinESMExports();
  try {
    const { text, data } = await run("locate", {
      path, queries: ["original", "replacement"], readDefs: true, include: "defs",
    });
    assert.ok(text.includes(before) && text.includes(after));
    assert.deepEqual(data, {
      results: [
        { query: "original", defs: [[path, ["original", 1, 1, "function", "function original()"], 0]] },
        { query: "replacement", defs: [[path, ["replacement", 1, 1, "function", "function replacement()"], 1]] },
      ],
      bodies: [{ path, start: 1, text: before }, { path, start: 1, text: after }],
    });
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

it("reports the parse cap without inventing an omitted definition count", async (t) => {
  const { write, run } = setup(t);
  for (let i = 0; i < 81; i++) write("file" + i + ".ts", "function capped() {}");
  const { data, text } = await run("locate", { queries: ["capped"], include: "defs" });
  assert.match(text, /partial scan: .*80-file cap/);
  record(data);
  assert.equal(data.parseLimit, 80);
  assert.ok(!("scanLimit" in data || "matchLimit" in data));
  assert.ok(Array.isArray(data.results));
  assert.equal(data.results[0].defs.length, 80);
  assert.ok(!("omittedDefs" in data.results[0]));
});

it("reports an explicit oversized file as not searched with its byte limit", async (t) => {
  const { write, run } = setup(t);
  const maxBytes = 2 * 1024 ** 2;
  write("large.txt", "x".repeat(maxBytes + 1));
  const large = await run("locate", { path: "large.txt", queries: ["absent"] });
  assert.equal(large.isError, true);
  assert.match(large.text, /large\.txt.*(?:not searched|too large|exceed).*2 MiB/i);
  assert.doesNotMatch(large.text, /No matches/);
  checkError(large.data, "FILE_TOO_LARGE");
  assert.partialDeepStrictEqual(large.data, { path: "large.txt", maxBytes });
});

it("reports a missing locate path as a structured error", async (t) => {
  const { run } = setup(t);
  const missing = await run("locate", { path: "missing.ts", queries: ["go"] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /missing\.ts/);
  checkError(missing.data, "PATH_NOT_FOUND");
});

it("reports a whitespace-only locate query as invalid after trimming", async (t) => {
  const { run } = setup(t);
  const invalid = await run("locate", { queries: [" \t"] });
  assert.equal(invalid.isError, true);
  assert.match(invalid.text, /non-empty query/i);
  checkError(invalid.data, "INVALID_ARGUMENTS");
});
