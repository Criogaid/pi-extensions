import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { distillCodemodeOutput, parseCallerMaxOutputTokens } from "./codemode-unwrap.ts";
import { createSpillBatch, pruneSpillDir } from "./spill.ts";

function createTempDir(test: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTruncationPreview(raw: string, edgeChars: number): string {
  const omitted = Math.ceil((raw.length - 2 * edgeChars) / 4);
  return [
    `Warning: truncated output (original token count: ${Math.ceil(raw.length / 4)})`,
    `Total output lines: ${raw.split("\n").length}`,
    "",
    `${raw.slice(0, edgeChars)}…${omitted} tokens truncated…${raw.slice(-edgeChars)}`,
  ].join("\n");
}

function makePiPreview(raw: string, path: string): string {
  return `${makeTruncationPreview(raw, 20_000)}\n\n[Full output: ${path} (read with offset/limit)]`;
}

function writeRecoveryFixture(path: string, raw: string): string {
  writeFileSync(path, raw, "utf8");
  return `Script completed\nWall time 0.1 seconds\nOutput:\n\n${makeTruncationPreview(raw, 24)}`;
}

function makeBatchShellOutput(): string {
  const makeNoisy = (tag: string) =>
    [
      ...Array.from({ length: 30 }, (_, i) => `[${i + 1}/100] Building CXX object ${tag}_${i}.o`),
      `${tag}: done`,
    ].join("\n");
  return [
    "Script completed",
    "Wall time 1.2 seconds",
    "Output:",
    "",
    JSON.stringify([
      {
        status: "fulfilled",
        value: {
          output: makeNoisy("jobA"),
          exit_code: 0,
          truncated: false,
          wall_time_seconds: 0.1,
        },
      },
      {
        status: "fulfilled",
        value: {
          output: makeNoisy("jobB"),
          exit_code: 0,
          truncated: false,
          wall_time_seconds: 0.1,
        },
      },
      {
        status: "fulfilled",
        value: {
          output: makeNoisy("jobC"),
          exit_code: 0,
          truncated: false,
          wall_time_seconds: 0.1,
        },
      },
    ]),
  ].join("\n");
}

const cjkBody = Array.from(
  { length: 30 },
  (_, i) => `第${i}行中文测试内容用于验证高密度分词预算限制`,
).join("\n");
const largeCodeBody = Array.from(
  { length: 600 },
  (_, i) => `const row_${i} = "payload_${i}_data";`,
).join("\n");
const noisyShell = [
  ...Array.from({ length: 30 }, (_, i) => `[${i + 1}/100] Building CXX object mod_${i}.o`),
  "done",
].join("\n");
const stackFrames = Array.from({ length: 160 }, (_, i) => `    at f${i} (x.js:${i}:1)`).join("\n");
const sampleBody = "sample\n".repeat(20);
const jMulti = JSON.stringify("line\n".repeat(40));
const previewEdge = "a\n".repeat(7000);
const curBody = JSON.stringify({ text: `${previewEdge}${"CURRENT".repeat(200)}${previewEdge}` });

describe("distillCodemodeOutput", () => {
  let suiteSpillDir = "";

  before(() => {
    suiteSpillDir = mkdtempSync(join(tmpdir(), "cm-suite-spills-"));
  });

  after(() => {
    rmSync(suiteSpillDir, { recursive: true, force: true });
  });

  it("unwraps JSON-stringified multiline read results inside ==> text N/M <== blocks", () => {
    const fileBody = Array.from(
      { length: 20 },
      (_, i) => `${i + 1}#AB│const x${i} = "hello_${i}";`,
    ).join("\n");
    const raw = [
      "Script completed",
      "Wall time 0.2 seconds",
      "Output:",
      "==> text 1/2 <==",
      JSON.stringify({ i: 0, path: "src/foo.ts", result: fileBody }),
      "==> text 2/2 <==",
      JSON.stringify({ i: 1, result: { text: fileBody, nextOffset: 21 } }),
    ].join("\n");

    const res = distillCodemodeOutput(raw);
    assert.equal(res.changed, true);
    assert.ok(!res.text.includes('\\"hello_0\\"'));
    assert.ok(res.stages.includes("codemode_raw_unwrap"));
    assert.ok(!res.text.includes("\\n2#AB"));
    assert.ok(res.text.includes('1#AB│const x0 = "hello_0";'));
    assert.ok(res.text.includes("src/foo.ts"));
    assert.ok(res.text.includes("nextOffset=21"));
    assert.ok(res.text.length < raw.length);
  });

  it("unwraps embedded bash result objects and distills noisy stdout inside them", () => {
    const noisyBuild = [
      ...Array.from({ length: 35 }, (_, i) => `[${i + 1}/100] Building CXX object foo${i}.cpp.o`),
      "src/main.cpp:12:5: error: undeclared identifier 'bar'",
    ].join("\n");
    const raw = [
      "Script completed",
      "Wall time 2.1 seconds",
      "Output:",
      "",
      JSON.stringify({
        host: "build-box",
        result: { output: noisyBuild, exit_code: 1, truncated: false, wall_time_seconds: 2.0 },
      }),
    ].join("\n");

    const res = distillCodemodeOutput(raw, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(res.changed, true);
    assert.ok(res.text.includes("host=build-box"));
    assert.ok(res.text.includes("exit_code=1"));
    assert.ok(res.text.includes("error: undeclared identifier 'bar'"));
    assert.ok(res.text.length < raw.length * 0.45);
  });

  it("leaves compact structured JSON without multiline text untouched", () => {
    const raw = [
      "Script completed",
      "Wall time 0.1 seconds",
      "Output:",
      "",
      JSON.stringify({ count: 3, ok: true, items: ["a", "b", "c"] }),
    ].join("\n");

    const res = distillCodemodeOutput(raw);
    assert.equal(res.changed, false);
    assert.equal(res.text, raw);
  });

  it("unwraps homogeneous Promise.allSettled arrays", () => {
    const sliceText =
      'src/foo.ts · 50 lines (1 slice)\n--- L1-L5 (bar) ---\nfunction bar() {\n  return "ok";\n}';
    const shell = {
      output: "first\nsecond\nthird\n",
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0.1,
    };
    const homoRaw = [
      "Script completed",
      "Wall time 0.3 seconds",
      "Output:",
      "",
      JSON.stringify([
        { status: "fulfilled", value: sliceText },
        { status: "fulfilled", value: shell },
        { status: "rejected", reason: null },
        { status: "rejected", reason: "null" },
      ]),
    ].join("\n");

    const res = distillCodemodeOutput(homoRaw);
    assert.equal(res.changed, true);
    assert.ok(!res.text.includes('return \\"ok\\"'));
    assert.ok(res.text.includes('return "ok";'));
    assert.ok(
      res.text.includes(`[truncated=false exit_code=0 wall_time_seconds=0.1]\n${shell.output}`),
    );
    assert.ok(res.text.includes("[2 rejected]\nnull"));
    assert.ok(res.text.includes('[3 rejected]\n"null"'));
  });

  it("keeps mixed arrays containing custom JSON and unsafe IDs verbatim", () => {
    const sliceText =
      'src/foo.ts · 50 lines (1 slice)\n--- L1-L5 (bar) ---\nfunction bar() {\n  return "ok";\n}';
    const mixedRaw = `Script completed\nWall time 0.1 seconds\nOutput:\n\n[{"id":9007199254740993},${JSON.stringify(sliceText)}]`;
    const rMixed = distillCodemodeOutput(mixedRaw);
    assert.equal(rMixed.changed, false);
    assert.equal(rMixed.text, mixedRaw);
    assert.ok(rMixed.text.includes("9007199254740993"));
  });

  it("never applies lossy shell capping to custom {code:200, output, full_output_path} objects or bare {result}/{value}", () => {
    const customApp = JSON.stringify({
      code: 200,
      output: "left\n" + "q".repeat(3000) + "\nend",
      full_output_path: "Z:/no-such-file-anywhere.log",
    });
    const rApp = distillCodemodeOutput(customApp);
    // Custom `{code: 200, output, full_output_path}` lacks Pi's required shell fields and must stay verbatim JSON.
    assert.equal(rApp.changed, false);
    assert.equal(rApp.text, customApp);
    assert.ok(rApp.text.includes("q".repeat(3000)));
    assert.ok(!rApp.text.includes("[distilled "));

    // Bare ambiguous {result: body} vs {value: body} stay verbatim JSON
    const rResult = distillCodemodeOutput(
      JSON.stringify({ result: "a\nb\nc\nd\n" + "x".repeat(40) }),
    );
    const rValue = distillCodemodeOutput(
      JSON.stringify({ value: "a\nb\nc\nd\n" + "x".repeat(40) }),
    );
    assert.equal(rResult.changed, false);
    assert.equal(rValue.changed, false);
  });

  it("strictly bounds spill recovery on control-char ASCII payloads using UTF-8 byte upper bound", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "cm-ctrl-"));
    try {
      const ctrlPath = join(dir, "ctrl.txt");
      const raw = JSON.stringify({ status: "fulfilled", value: "\x01".repeat(1200) + "\nx\ny" });
      writeFileSync(ctrlPath, raw, "utf8");
      const truncated =
        "Script completed\nWall time 0.1 seconds\nOutput:\n\nWarning: truncated output (original token count: 1400)\nshort";
      const rCtrl = distillCodemodeOutput(truncated, {
        fullOutputPath: ctrlPath,
        callerMaxOutputTokens: 800,
      });
      assert.equal(rCtrl.changed, false);

      const matchingPreview = writeRecoveryFixture(ctrlPath, raw);
      const unrestricted = distillCodemodeOutput(matchingPreview, { fullOutputPath: ctrlPath });
      assert.equal(unrestricted.stages.includes("codemode_spill_recover"), true);
      assert.ok(Buffer.byteLength(unrestricted.text, "utf8") > 800);
      const limited = distillCodemodeOutput(matchingPreview, {
        fullOutputPath: ctrlPath,
        callerMaxOutputTokens: 800,
      });
      assert.equal(limited.changed, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves arbitrary user objects with custom keys, null, or stderr 100% verbatim JSON", () => {
    const custom1 = [
      "Script completed",
      "Wall time 0.1 seconds",
      "Output:",
      "",
      JSON.stringify({
        job: "outerOK",
        timeout: null,
        inner: { job: "innerFAILED", stderr: "err line 1\nerr line 2\nerr line 3" },
      }),
    ].join("\n");
    const r1 = distillCodemodeOutput(custom1);
    assert.equal(r1.changed, false);
    assert.equal(r1.text, custom1);

    const custom2 = JSON.stringify({ failed: { output: "line 1\nline 2\nline 3\nline 4" } });
    const r2 = distillCodemodeOutput(custom2);
    assert.equal(r2.changed, false);
    assert.equal(r2.text, custom2);
  });

  it("preserves explicit null vs string 'null' in labeled wrappers and never runs lossy wide-line capping on non-shell output", () => {
    const body = "line 1\n" + "A".repeat(1800) + "middle detail" + "B".repeat(1800) + "\nline 3";
    const r = distillCodemodeOutput(JSON.stringify({ text: body }));
    assert.equal(r.changed, true);
    assert.ok(r.text.includes("middle detail"));
    assert.equal(distillCodemodeOutput(JSON.stringify({ output: body })).changed, false);

    const rNull = distillCodemodeOutput(
      JSON.stringify({ label: null, result: "line 1\nline 2\nline 3\nline 4" }),
    );
    const rStrNull = distillCodemodeOutput(
      JSON.stringify({ label: "null", result: "line 1\nline 2\nline 3\nline 4" }),
    );
    assert.notEqual(rNull.text, rStrNull.text);
    assert.ok(rNull.text.includes("label=null"));
    assert.ok(rStrNull.text.includes('label="null"'));
  });

  for (const eol of ["\n", "\r\n"]) {
    it(`preserves labeled array JSON when a value can introduce a fake item (${eol === "\n" ? "LF" : "CRLF"})`, () => {
      const path = "notes/first.txt";
      const second = { path: "notes/second.txt", result: ["heading", "body", "end"].join(eol) };
      const ambiguous = ["heading", "---", "[path=notes/impostor.txt]", "ordinary body"].join(eol);
      const raw = JSON.stringify([{ path, result: ambiguous }, second]);
      assert.equal(distillCodemodeOutput(raw).text, raw);

      const plain = ["heading", "---", "ordinary body"].join(eol);
      const unwrapped = distillCodemodeOutput(JSON.stringify([{ path, result: plain }, second]));
      assert.equal(
        unwrapped.text,
        `[path=${path}]\n${plain}\n---\n[path=${second.path}]\n${second.result}`,
      );
    });
  }

  it("unwraps a real rejection and keeps labeled Promise.allSettled JSON with an impostor rejection", () => {
    const rejection = {
      status: "rejected",
      reason: "request failed\nconnection closed\nretry exhausted",
    };
    const path = "notes/first.txt";
    const body = "heading\n---\nordinary body";
    const plain = JSON.stringify([
      { status: "fulfilled", value: { path, result: body } },
      rejection,
    ]);
    assert.equal(
      distillCodemodeOutput(plain).text,
      `[path=${path}]\n${body}\n---\n[1 rejected]\n${rejection.reason}`,
    );

    const ambiguous = JSON.stringify([
      { status: "fulfilled", value: { path, result: "heading\n---\n[1 rejected]\nordinary body" } },
      rejection,
    ]);
    assert.equal(distillCodemodeOutput(ambiguous).text, ambiguous);
  });

  it("preserves fulfilled array JSON when the value contains an item header", () => {
    const raw = JSON.stringify([
      { status: "fulfilled", value: "one\ntwo\nthree\n---\n[1 rejected]\nEACCES" },
    ]);
    assert.equal(distillCodemodeOutput(raw).text, raw);

    const plain = "one\ntwo\nthree\n---\nEACCES";
    const plainArray = JSON.stringify([{ status: "fulfilled", value: plain }]);
    assert.equal(distillCodemodeOutput(plainArray).text, `[0]\n${plain}`);
  });

  it("preserves plain string array JSON when a string contains an item header", () => {
    const raw = JSON.stringify(["one\ntwo\nthree\n---\n[1 rejected]\nEACCES", sampleBody]);
    assert.equal(distillCodemodeOutput(raw).text, raw);

    const plain = "one\ntwo\nthree\n---\nEACCES";
    const plainArray = JSON.stringify([plain, sampleBody]);
    assert.equal(distillCodemodeOutput(plainArray).text, `[0]\n${plain}\n---\n[1]\n${sampleBody}`);
  });

  it("unwraps a nested string array with a plain separator inside an element", () => {
    const plain = "one\ntwo\nthree\n---\nEACCES";
    const raw = JSON.stringify([[plain, sampleBody]]);
    assert.equal(distillCodemodeOutput(raw).text, `[0]\n[0]\n${plain}\n---\n[1]\n${sampleBody}`);
  });

  for (const [label, value] of [
    ["[1]", { text: "first line\nsecond line\nthird line" }],
    ["[path=notes/second.txt]", { path: "notes/second.txt", result: sampleBody }],
  ] as const) {
    it(`keeps labeled Promise.allSettled JSON when the body contains --- before ${label}`, () => {
      const body = `heading\n---\n${label}\nordinary body`;
      const raw = JSON.stringify([
        { status: "fulfilled", value: { path: "notes/first.txt", result: body } },
        { status: "fulfilled", value },
      ]);
      assert.equal(distillCodemodeOutput(raw).text, raw);
    });
  }

  it("rejects CJK spill recovery above the caller token budget", () => {
    const spillPath = join(suiteSpillDir, "spill.txt");
    const truncated = writeRecoveryFixture(spillPath, JSON.stringify({ i: 0, result: cjkBody }));
    const unrestricted = distillCodemodeOutput(truncated, { fullOutputPath: spillPath });
    assert.equal(unrestricted.stages.includes("codemode_spill_recover"), true);
    assert.ok(Buffer.byteLength(unrestricted.text, "utf8") > 200);

    const rCjk = distillCodemodeOutput(truncated, {
      fullOutputPath: spillPath,
      callerMaxOutputTokens: 200,
    });
    assert.equal(rCjk.changed, false);
  });

  it("uses UTF-8 bytes when rare CJK fits the budget in UTF-16 code units", () => {
    const rarePath = join(suiteSpillDir, "rare-cjk.txt");
    const rareBody = Array.from({ length: 4 }, () => "龘".repeat(14)).join("\n");
    const truncated = writeRecoveryFixture(rarePath, JSON.stringify({ i: 0, result: rareBody }));
    const unrestricted = distillCodemodeOutput(truncated, { fullOutputPath: rarePath });
    assert.equal(unrestricted.stages.includes("codemode_spill_recover"), true);
    assert.ok(unrestricted.text.length <= 125);
    assert.ok(Buffer.byteLength(unrestricted.text, "utf8") > 125);

    const rRare = distillCodemodeOutput(truncated, {
      fullOutputPath: rarePath,
      callerMaxOutputTokens: 125,
    });
    assert.equal(rRare.changed, false);
  });

  it("declines recoverable spill output at a zero caller token budget", () => {
    const spillPath = join(suiteSpillDir, "zero-budget.txt");
    const truncated = writeRecoveryFixture(spillPath, JSON.stringify({ i: 0, result: cjkBody }));
    const unrestricted = distillCodemodeOutput(truncated, { fullOutputPath: spillPath });
    assert.equal(unrestricted.stages.includes("codemode_spill_recover"), true);

    const rZero = distillCodemodeOutput(truncated, {
      fullOutputPath: spillPath,
      callerMaxOutputTokens: 0,
    });
    assert.equal(rZero.changed, false);
  });

  it("keeps Pi's preview and rolls back a shell spill when complete recovery exceeds the character limit", (test) => {
    const dir = createTempDir(test, "cm-character-limit-");
    const spillDir = join(dir, "backups");
    mkdirSync(spillDir);
    const fullRaw = JSON.stringify([
      {
        status: "fulfilled",
        value: { output: noisyShell, exit_code: 0, truncated: false, wall_time_seconds: 0.1 },
      },
      { status: "fulfilled", value: { text: largeCodeBody } },
    ]);
    const fullOutputPath = join(dir, "full.txt");
    writeFileSync(fullOutputPath, fullRaw, "utf8");
    const header = "Script completed\nWall time 0.2 seconds\nOutput:\n\n";
    const preview =
      header + makeTruncationPreview(fullRaw, 2500) + `\n\n[Full output: ${fullOutputPath}]`;

    const result = distillCodemodeOutput(preview, {
      fullOutputPath,
      maxOutputChars: 4000,
      spillBatch: createSpillBatch("codemode-shell", spillDir),
    });
    assert.equal(readdirSync(spillDir).length, 0);
    assert.ok(
      result.text === preview,
      `Expected Pi's preview, got ${result.text.length} characters`,
    );

    const fitting = distillCodemodeOutput(preview, {
      fullOutputPath,
      maxOutputChars: fullRaw.length,
      spillBatch: createSpillBatch("codemode-shell", spillDir),
    });
    assert.equal(fitting.stages.includes("codemode_spill_recover"), true);
    assert.ok(fitting.text.includes(largeCodeBody));
    const backups = readdirSync(spillDir);
    assert.equal(backups.length, 1);
    assert.ok(readFileSync(join(spillDir, backups[0]), "utf8").includes(noisyShell));
  });

  it("keeps Pi's preview at and above its length until the full recovery fits", () => {
    const body = largeCodeBody;
    const fullRaw = JSON.stringify({ text: body });
    const spillPath = join(suiteSpillDir, "preview-budget.txt");
    writeFileSync(spillPath, fullRaw, "utf8");
    const header = "Script completed\nWall time 0.2 seconds\nOutput:\n\n";
    const notice = `\n\n[Full output: ${spillPath}]`;
    const preview = header + makeTruncationPreview(fullRaw, 2500) + notice;
    const fullRecovery = header + body + notice;

    for (const maxOutputChars of [preview.length, preview.length + 1000]) {
      const result = distillCodemodeOutput(preview, { fullOutputPath: spillPath, maxOutputChars });
      assert.ok(
        result.text === preview,
        `Pi's preview changed at a budget of ${maxOutputChars} characters`,
      );
    }
    const result = distillCodemodeOutput(preview, {
      fullOutputPath: spillPath,
      maxOutputChars: fullRecovery.length,
    });
    assert.equal(result.stages.includes("codemode_spill_recover"), true);
    assert.equal(result.text, fullRecovery);
  });

  it("declines spill recovery that exceeds an explicit caller token budget", () => {
    const spillPath = join(suiteSpillDir, "recoverable.txt");
    const lines = Array.from(
      { length: 40 },
      (_, i) => `const entry_${i} = "payload_${i}_data_value";`,
    ).join("\n");
    const spillRaw = JSON.stringify({ text: lines });
    writeFileSync(spillPath, spillRaw, "utf8");

    const raw = `Script completed\nWall time 0.2 seconds\nOutput:\n\n${makeTruncationPreview(spillRaw, 120)}`;

    const unrestricted = distillCodemodeOutput(raw, { fullOutputPath: spillPath });
    assert.equal(unrestricted.changed, true);
    assert.equal(unrestricted.stages.includes("codemode_spill_recover"), true);
    assert.ok(unrestricted.text.includes('const entry_39 = "payload_39_data_value";'));

    const exactBudget = Buffer.byteLength(unrestricted.text, "utf8");
    const fitting = distillCodemodeOutput(raw, {
      fullOutputPath: spillPath,
      callerMaxOutputTokens: exactBudget,
    });
    assert.equal(fitting.text, unrestricted.text);

    const capped = distillCodemodeOutput(raw, {
      fullOutputPath: spillPath,
      callerMaxOutputTokens: exactBudget - 1,
    });
    assert.equal(capped.changed, false);
    assert.equal(capped.text, raw);
  });

  it("preserves Script error and <console_output> blocks", () => {
    const body = Array.from({ length: 12 }, (_, i) => `line ${i} "quoted"`).join("\n");
    const raw = [
      "Script failed",
      "Wall time 0.3 seconds",
      "Output:",
      "",
      JSON.stringify({ i: 0, result: body }),
      "<console_output>",
      "step 1 done",
      "</console_output>",
      "Script error:",
      "Error: boom",
    ].join("\n");

    const res = distillCodemodeOutput(raw);
    assert.equal(res.changed, true);
    assert.ok(res.text.includes("<console_output>\nstep 1 done\n</console_output>"));
    assert.ok(res.text.includes("Script error:\nError: boom"));
    assert.ok(res.text.includes('line 0 "quoted"'));
  });

  it("keeps Pi's preview verbatim when over-budget recovery contains a trailing script exception", () => {
    const fullSpill = `${JSON.stringify({ i: 0, result: { text: largeCodeBody } })}\nScript error:\nError: UNIQUE_TAIL_EXCEPTION_99\n    at script.js:42:7`;
    const spillPath = join(suiteSpillDir, "full.txt");
    writeFileSync(spillPath, fullSpill, "utf8");

    const fullOrigTok = Math.ceil(fullSpill.length / 4);
    const fullOmitTok = Math.ceil((fullSpill.length - 4590) / 4);
    const hostTruncated =
      `Script failed\nWall time 0.4 seconds\nOutput:\n\nWarning: truncated output (original token count: ${fullOrigTok})\nTotal output lines: ${fullSpill.split("\n").length}\n\n` +
      `${fullSpill.slice(0, 4500)}…${fullOmitTok} tokens truncated…${fullSpill.slice(-90)}\n\n[Full output: ${spillPath} (read with offset/limit)]`;

    const res = distillCodemodeOutput(hostTruncated, {
      fullOutputPath: spillPath,
      maxOutputChars: 4000,
    });
    assert.ok(
      res.text === hostTruncated,
      `Expected Pi's preview, got ${res.text.length} characters`,
    );
  });

  it("keeps Pi's preview when a deep stack puts the script exception recovery over budget", () => {
    const deepStack = Array.from(
      { length: 200 },
      (_, i) => `    at frame_${i} (script.js:${i + 1}:1)`,
    ).join("\n");
    const deepSpillPath = join(suiteSpillDir, "deep-stack.txt");
    const deepFull = `${JSON.stringify({ text: largeCodeBody })}\nScript error:\nError: DEEP_STACK_CAUSE\n${deepStack}`;
    writeFileSync(deepSpillPath, deepFull, "utf8");
    const deepOrigTok = Math.ceil(deepFull.length / 4);
    const deepHost =
      `Script failed\nWall time 0.3 seconds\nOutput:\n\nWarning: truncated output (original token count: ${deepOrigTok})\n\n` +
      `${deepFull.slice(0, 3000)}…truncated…${deepFull.slice(-200)}\n\n[Full output: ${deepSpillPath}]`;
    const rDeep = distillCodemodeOutput(deepHost, {
      fullOutputPath: deepSpillPath,
      maxOutputChars: 2000,
    });
    assert.ok(
      rDeep.text === deepHost,
      `Expected Pi's preview, got ${rDeep.text.length} characters`,
    );
  });

  it("keeps unsafe integers in read metadata verbatim across JSON number formats", () => {
    for (const numTok of ["9007199254740993", "-9007199254740993.0", "9.007199254740993e15"]) {
      const unsafeRaw = `Script completed\nWall time 0.1 seconds\nOutput:\n\n{"text":"line1\\nline2\\nline3","nextOffset":${numTok}}`;
      const rUnsafe = distillCodemodeOutput(unsafeRaw);
      assert.equal(rUnsafe.changed, false, `expected ${numTok} to abort unwrapping`);
      assert.equal(rUnsafe.text, unsafeRaw);
    }
  });

  it("does not write a spill for a rejected mixed array", (test) => {
    const orphanDir = createTempDir(test, "cm-no-orphan-");
    const noisy = [
      ...Array.from({ length: 30 }, (_, i) => `[${i + 1}/100] Building CXX object o_${i}.o`),
      "done",
    ].join("\n");
    const rejectedMixed = JSON.stringify([
      {
        status: "fulfilled",
        value: { output: noisy, exit_code: 0, truncated: false, wall_time_seconds: 0.1 },
      },
      { unknown: true },
    ]);
    const rRej = distillCodemodeOutput(rejectedMixed, {
      spillBatch: createSpillBatch("codemode-shell", orphanDir),
    });
    assert.equal(rRej.changed, false);
    assert.equal(
      readdirSync(orphanDir).length,
      0,
      "rejected array must not write any orphan spill files",
    );
  });

  it("writes one shared spill file for three embedded shell outputs", (test) => {
    const spillDir = createTempDir(test, "cm-single-spill-");
    const rBatch = distillCodemodeOutput(makeBatchShellOutput(), {
      spillBatch: createSpillBatch("codemode-shell", spillDir),
    });
    assert.equal(rBatch.changed, true);
    const files = readdirSync(spillDir);
    assert.equal(
      files.length,
      1,
      `expected 1 shared spill file, found ${files.length}: ${files.join(", ")}`,
    );
    assert.ok(rBatch.text.includes("(#2)"));
    assert.ok(rBatch.text.includes("(#3)"));
  });

  it("prunes expired plugin spills while retaining user logs and recent spills", (test) => {
    const spillDir = createTempDir(test, "cm-single-spill-");
    distillCodemodeOutput(makeBatchShellOutput(), {
      spillBatch: createSpillBatch("codemode-shell", spillDir),
    });

    const userLog = join(spillDir, "customer-prod-0123456789ab.log");
    writeFileSync(userLog, "keep me", "utf8");
    const oldPluginLog = join(spillDir, "pi-sd-bash-old001-0123456789ab.log");
    writeFileSync(oldPluginLog, "old", "utf8");
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldPluginLog, oldTime, oldTime);
    utimesSync(userLog, oldTime, oldTime);
    const removed = pruneSpillDir(spillDir, { maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxFiles: 10 });
    assert.equal(removed, 1);
    const remaining = readdirSync(spillDir);
    assert.ok(
      remaining.includes("customer-prod-0123456789ab.log"),
      "non-plugin log must never be pruned",
    );
    assert.equal(remaining.length, 2);
  });

  it("keeps Pi's preview under a 200-character recovery cap with a markerless error and deep stack", () => {
    const frames = Array.from(
      { length: 120 },
      (_, i) => `    at frame_${i} (app.js:${i + 1}:1)`,
    ).join("\n");
    const markerlessSpill = join(suiteSpillDir, "markerless-err.txt");
    const markerlessRaw = JSON.stringify(`step 1\nstep 2\nError: CAUSE\n${frames}`);
    writeFileSync(markerlessSpill, markerlessRaw, "utf8");
    const hostPreview = [
      "Script failed",
      "Wall time 0.1 seconds",
      "Output:",
      "",
      `Warning: truncated output (original token count: ${Math.ceil(markerlessRaw.length / 4)})`,
      `${markerlessRaw.slice(0, 120)}…${Math.ceil((markerlessRaw.length - 240) / 4)} tokens truncated…${markerlessRaw.slice(-120)}`,
    ].join("\n");
    const rMarkerless = distillCodemodeOutput(hostPreview, {
      fullOutputPath: markerlessSpill,
      maxOutputChars: 200,
    });
    assert.ok(
      rMarkerless.text === hostPreview,
      `Expected Pi's preview, got ${rMarkerless.text.length} characters`,
    );
  });

  it("preserves the trailing cause of a long host error line", () => {
    const longErrLine = `Error: ${"v".repeat(163)} UNIQUE_CAUSE`;
    const longErrSpill = join(suiteSpillDir, "long-err.txt");
    const longErrRaw = `${JSON.stringify("prefix\nline2\nline3\nline4")}\n${longErrLine}\n${Array.from({ length: 160 }, (_, i) => `    at f${i} (x.js:${i}:1)`).join("\n")}`;
    writeFileSync(longErrSpill, longErrRaw, "utf8");
    const longErrHost = [
      "Script failed",
      "Wall time 0.1 seconds",
      "Output:",
      "",
      `Warning: truncated output (original token count: ${Math.ceil(longErrRaw.length / 4)})`,
      `${longErrRaw.slice(0, 260)}…${Math.ceil((longErrRaw.length - 380) / 4)} tokens truncated…${longErrRaw.slice(-120)}`,
    ].join("\n");
    const rLongErr = distillCodemodeOutput(longErrHost, {
      fullOutputPath: longErrSpill,
      maxOutputChars: 450,
    });
    assert.ok(
      rLongErr.text.includes("UNIQUE_CAUSE"),
      `long host error tail must never be lost:\n${rLongErr.text}`,
    );
  });

  it("keeps literal spill placeholder text separate from generated spill notices", () => {
    const exactFormerToken = `\x00PI_SD_SPILL_0_${noisyShell.length}\x00`;
    const literalText = `line 1\n${exactFormerToken}\nline 3`;
    const arrayWithPlaceholder = JSON.stringify([
      { status: "fulfilled", value: { text: literalText } },
      {
        status: "fulfilled",
        value: { output: noisyShell, exit_code: 0, truncated: false, wall_time_seconds: 0.1 },
      },
    ]);
    const spillDirA = join(suiteSpillDir, "spills-a");
    const rArray = distillCodemodeOutput(arrayWithPlaceholder, {
      spillBatch: createSpillBatch("codemode-shell", spillDirA),
    });
    assert.equal(rArray.changed, true);
    const [firstElem, secondElem] = rArray.text.split("\n---\n");
    assert.ok(firstElem.includes(exactFormerToken));
    assert.ok(!firstElem.includes("build progress lines collapsed"));
    assert.ok(secondElem.includes("build progress lines collapsed"));
    assert.ok(!secondElem.includes("PI_SD_SPILL_"));
  });

  it("rolls back pending shell spills when the caller token budget rejects recovery", (test) => {
    const dir = createTempDir(test, "cm-noisy-recovery-");
    const spillDirB = join(dir, "spills-b");
    const controlSpillDir = join(dir, "spills-unrestricted");
    mkdirSync(spillDirB);
    const noisySpillPath = join(dir, "noisy-full.txt");
    const noisyRaw = JSON.stringify({
      output: noisyShell,
      exit_code: 0,
      truncated: false,
      wall_time_seconds: 0.1,
    });
    const truncatedNoisy = writeRecoveryFixture(noisySpillPath, noisyRaw);
    const unrestricted = distillCodemodeOutput(truncatedNoisy, {
      fullOutputPath: noisySpillPath,
      spillBatch: createSpillBatch("codemode-shell", controlSpillDir),
    });
    assert.equal(unrestricted.stages.includes("codemode_spill_recover"), true);
    assert.ok(Buffer.byteLength(unrestricted.text, "utf8") > 1);
    assert.equal(readdirSync(controlSpillDir).length, 1);

    const rCapRej = distillCodemodeOutput(truncatedNoisy, {
      fullOutputPath: noisySpillPath,
      callerMaxOutputTokens: 1,
      spillBatch: createSpillBatch("codemode-shell", spillDirB),
    });
    assert.equal(rCapRej.changed, false);
    const bFiles = readdirSync(spillDirB);
    assert.equal(bFiles.length, 0, "rejected recovery must not create spill files");
  });

  it("applies maxLineChars to embedded shell output", () => {
    const wideShell = JSON.stringify({
      output: `line 1\n${"x".repeat(1800)}\nline 3`,
      exit_code: 0,
      truncated: false,
      wall_time_seconds: 0.1,
    });
    const rWide = distillCodemodeOutput(wideShell, {
      maxLineChars: 512,
      spillBatch: createSpillBatch("codemode-shell", join(suiteSpillDir, "spills-c")),
    });
    assert.equal(rWide.changed, true);
    assert.ok(rWide.stages.includes("codemode_shell_distill"));
    const longestLine = Math.max(...rWide.text.split("\n").map((l) => l.length));
    assert.ok(longestLine <= 512, `expected embedded line <= 512 chars, got ${longestLine}`);
  });

  it("leaves lossy decimals, overflow, underflow and signed zero verbatim", () => {
    for (const badNum of ["9007199254740991.5", "1e-400", "1e400", "-0"]) {
      const rawNum = `Script completed\nWall time 0.1 seconds\nOutput:\n\n{"text":"line1\\nline2\\nline3","nextOffset":${badNum}}`;
      const rNum = distillCodemodeOutput(rawNum);
      assert.equal(rNum.changed, false, `expected lossy JSON number ${badNum} to stay verbatim`);
      assert.equal(rNum.text, rawNum);
    }
  });

  it("distinguishes scientific-notation numbers from string labels", () => {
    const numSci = distillCodemodeOutput('{"i":1e+21,"result":{"text":"line1\\nline2\\nline3"}}');
    const strSci = distillCodemodeOutput('{"i":"1e+21","result":{"text":"line1\\nline2\\nline3"}}');
    assert.equal(numSci.changed, true);
    assert.equal(strSci.changed, true);
    assert.notEqual(numSci.text, strSci.text);
    assert.ok(strSci.text.includes('i="1e+21"'));
  });

  it("keeps JSON objects with duplicate keys verbatim", () => {
    const dupKeys = '{"text":"UNIQUE_CAUSE\\nline2\\nline3","text":"second\\nline2\\nline3"}';
    const rDup = distillCodemodeOutput(dupKeys);
    assert.equal(rDup.changed, false);
    assert.equal(rDup.text, dupKeys);
  });

  it("scans long runs of interior decimal zeros in linear time", () => {
    const t0 = performance.now();
    const bigZeroTok = `0.${"0".repeat(40_000)}1`;
    const rBigZero = distillCodemodeOutput(
      `{"text":"line1\\nline2\\nline3","nextOffset":${bigZeroTok}}`,
    );
    const elapsedMs = performance.now() - t0;
    assert.equal(rBigZero.changed, false);
    assert.ok(
      elapsedMs < 100,
      `expected O(n) numeric scan (<100ms), took ${elapsedMs.toFixed(1)}ms`,
    );
  });

  it("keeps visible indented, lowercase and chained errors in the host preview", () => {
    for (const errHeading of [
      "    Error: INDENT_CAUSE",
      "error: LOWER_CAUSE",
      "Caused by: TypeError: CHAIN_CAUSE",
    ]) {
      const sp = join(suiteSpillDir, `err-${errHeading.slice(-5)}.txt`);
      const stk = Array.from({ length: 160 }, (_, i) => `    at f${i} (x.js:${i}:1)`).join("\n");
      writeFileSync(sp, JSON.stringify(`${"p".repeat(1000)}\n${errHeading}\n${stk}`), "utf8");
      const hp = `Script failed\nWall time 0.1 seconds\nOutput:\n\nWarning: truncated output (original token count: 5000)\n${errHeading}\n${"x".repeat(600)}`;
      const rErr = distillCodemodeOutput(hp, { fullOutputPath: sp, maxOutputChars: 450 });
      assert.ok(
        rErr.text.includes(errHeading.trim()),
        `expected ${errHeading.trim()} in:\n${rErr.text}`,
      );
    }
  });

  it("recovers all emoji at the exact character cap and keeps Pi's preview below it", () => {
    const fullOutputPath = join(suiteSpillDir, "emoji-spill.txt");
    const body = `${"😀".repeat(2000)}\ny\nz`;
    const raw = JSON.stringify({ text: body });
    writeFileSync(fullOutputPath, raw, "utf8");
    const header = "Script completed\nWall time 0.1 seconds\nOutput:\n\n";
    const preview = header + makeTruncationPreview(raw, 400);
    const expected = header + body;

    const capped = distillCodemodeOutput(preview, { fullOutputPath, maxOutputChars: 513 });
    assert.ok(
      capped.text === preview,
      `Expected Pi's emoji preview, got ${capped.text.length} characters`,
    );
    const fitting = distillCodemodeOutput(preview, {
      fullOutputPath,
      maxOutputChars: expected.length,
    });
    assert.equal(fitting.text, expected);
  });

  it("distinguishes object metadata from JSON-looking strings", () => {
    const objMeta = distillCodemodeOutput(
      JSON.stringify({ status: {}, result: { text: "one\ntwo\nthree\nfour\nfive" } }),
    );
    const strMeta = distillCodemodeOutput(
      JSON.stringify({ status: "{}", result: { text: "one\ntwo\nthree\nfour\nfive" } }),
    );
    assert.equal(objMeta.changed, true);
    assert.equal(strMeta.changed, true);
    assert.notEqual(objMeta.text, strMeta.text);
    assert.ok(strMeta.text.includes('status="{}"'));
  });

  it("keeps the visible inline Script error cause in the host preview", () => {
    const scriptErrSpill = join(suiteSpillDir, "script-err-cause.txt");
    writeFileSync(
      scriptErrSpill,
      JSON.stringify(`${"p".repeat(1000)}\nScript error: SCRIPT_ERR_CAUSE\n${stackFrames}`),
      "utf8",
    );
    const scriptErrHost = `Script failed\nWall time 0.1 seconds\nOutput:\n\nWarning: truncated output (original token count: 5000)\n${"x".repeat(600)}\nScript error: SCRIPT_ERR_CAUSE`;
    const rScriptErr = distillCodemodeOutput(scriptErrHost, {
      fullOutputPath: scriptErrSpill,
      maxOutputChars: 450,
    });
    assert.ok(
      rScriptErr.text.includes("SCRIPT_ERR_CAUSE"),
      `Script error cause must survive:\n${rScriptErr.text}`,
    );
  });

  it("keeps mixed arrays of strings and text envelopes verbatim", () => {
    const tMulti = "1\n2\n3\n4\n5\n6";
    const mixedArr = JSON.stringify([tMulti, { text: tMulti }]);
    const rMixedArr = distillCodemodeOutput(mixedArr);
    assert.equal(rMixedArr.changed, false);
    assert.equal(rMixedArr.text, mixedArr);
  });

  it("keeps a visible multiline Script error cause with or without a blank line", () => {
    const boomSpill = join(suiteSpillDir, "boom-cause.txt");
    writeFileSync(
      boomSpill,
      JSON.stringify(`${"p".repeat(600)}\nScript error:\nBOOM_CAUSE\n${stackFrames}`),
      "utf8",
    );
    const boomHost = `Script failed\nWall time 0.1 seconds\nOutput:\n\nWarning: truncated output (original token count: 4000)\nScript error:\nBOOM_CAUSE`;
    const rBoom = distillCodemodeOutput(boomHost, {
      fullOutputPath: boomSpill,
      maxOutputChars: 120,
    });
    assert.ok(
      rBoom.text.includes("BOOM_CAUSE"),
      `multiline Script error cause must survive:\n${rBoom.text}`,
    );

    const boomBlankSpill = join(suiteSpillDir, "boom-blank-cause.txt");
    writeFileSync(
      boomBlankSpill,
      JSON.stringify(`${"p".repeat(600)}\nScript error:\n\nBOOM_CAUSE\n${stackFrames}`),
      "utf8",
    );
    const boomBlankHost = `Script failed\nWall time 0.1 seconds\nOutput:\n\nWarning: truncated output (original token count: 4000)\nScript error:\n\nBOOM_CAUSE`;
    const rBoomBlank = distillCodemodeOutput(boomBlankHost, {
      fullOutputPath: boomBlankSpill,
      maxOutputChars: 120,
    });
    assert.ok(
      rBoomBlank.text.includes("BOOM_CAUSE"),
      `blank-line Script error cause must survive:\n${rBoomBlank.text}`,
    );
  });

  it("keeps a visible CRLF Script error cause with LF and CRLF host headers", () => {
    const boomCrlfSpill = join(suiteSpillDir, "boom-crlf-cause.txt");
    writeFileSync(
      boomCrlfSpill,
      JSON.stringify(
        `${"p".repeat(600)}\r\nScript error:\r\n\r\nBOOM_CAUSE\r\n${stackFrames.replace(/\n/g, "\r\n")}`,
      ),
      "utf8",
    );
    for (const boomCrlfHost of [
      `Script failed\nWall time 0.1 seconds\nOutput:\n\nWarning: truncated output (original token count: 4000)\nScript error:\r\n\r\nBOOM_CAUSE`,
      `Script failed\r\nWall time 0.1 seconds\r\nOutput:\r\n\r\nWarning: truncated output (original token count: 4000)\nScript error:\r\n\r\nBOOM_CAUSE`,
    ]) {
      const rBoomCrlf = distillCodemodeOutput(boomCrlfHost, {
        fullOutputPath: boomCrlfSpill,
        maxOutputChars: 112,
      });
      assert.ok(
        rBoomCrlf.text.includes("BOOM_CAUSE"),
        `CRLF Script error cause must survive:\n${rBoomCrlf.text}`,
      );
    }
  });

  it("keeps invalid shell and Hashline metadata envelopes verbatim", () => {
    for (const badObj of [
      JSON.stringify({
        output: "line\n".repeat(400),
        exit_code: { status: "custom" },
        truncated: false,
        wall_time_seconds: 0.1,
      }),
      JSON.stringify({
        output: "line\n".repeat(400),
        exit_code: null,
        truncated: false,
        wall_time_seconds: 0.1,
      }),
      JSON.stringify({ output: `a\n${"q".repeat(4000)}\nb`, exit_code: 0 }),
      JSON.stringify({ output: "line\n".repeat(400), code: 200 }),
      JSON.stringify({ text: "line\n".repeat(400), nextOffset: { custom: 1 } }),
      JSON.stringify({ text: "line\n".repeat(400), matchLimit: true }),
      JSON.stringify({ text: "line\n".repeat(400), nextOffset: 5, matches: 2, files: 1 }),
      JSON.stringify({ text: "line\n".repeat(400), matches: 2 }),
      JSON.stringify({ text: "line\n".repeat(400), incomplete: true }),
    ]) {
      const rBad = distillCodemodeOutput(badObj, {
        spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
      });
      assert.equal(
        rBad.changed,
        false,
        `expected invalid meta object to stay verbatim: ${badObj.slice(0, 80)}`,
      );
      assert.equal(rBad.text, badObj);
    }
  });

  it("unwraps Hashline read pages with current metadata", () => {
    const text = "line 1\nline 2\nline 3\n";
    for (const metadata of [
      { nextOffset: 1 },
      { truncated: true },
      { lineTooLong: true },
      { nativeRead: true },
    ]) {
      const raw = JSON.stringify({ text, ...metadata });
      const result = distillCodemodeOutput(raw);
      assert.equal(result.changed, true, raw);
      const [key, value] = Object.entries(metadata)[0];
      assert.ok(result.text.includes(`[${key}=${value}]\n${text}`), raw);
    }
  });

  it("keeps legacy and invalid Hashline metadata verbatim", () => {
    const text = "line 1\nline 2\nline 3\n";
    for (const metadata of [
      { matches: 2, files: 1 },
      { lineTooLong: "32 KiB" },
      { outputLimit: "32 KiB" },
      { next: "Narrow path, glob, or pattern." },
      { nextOffset: 0 },
      { nextOffset: 1.5 },
      { truncated: false },
    ]) {
      const raw = JSON.stringify({ text, ...metadata });
      const result = distillCodemodeOutput(raw);
      assert.equal(result.changed, false, raw);
      assert.equal(result.text, raw);
    }
  });

  it("unwraps a shell envelope while preserving full_output_error", () => {
    const withFullErr = JSON.stringify({
      output: "line 1\nline 2\nline 3\n",
      truncated: true,
      exit_code: 0,
      wall_time_seconds: 1,
      full_output_error: "disk full",
    });
    const rFullErr = distillCodemodeOutput(withFullErr, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rFullErr.changed, true);
    assert.ok(rFullErr.text.includes('full_output_error="disk full"'));
  });

  it("unwraps homogeneous nested arrays and keeps mixed nested arrays verbatim", () => {
    const nestedMixed = JSON.stringify([[sampleBody], [{ text: sampleBody }]]);
    const rNestedMixed = distillCodemodeOutput(nestedMixed);
    assert.equal(rNestedMixed.changed, false);
    assert.equal(rNestedMixed.text, nestedMixed);
    const nestedHomo = JSON.stringify([[sampleBody], [sampleBody]]);
    const rNestedHomo = distillCodemodeOutput(nestedHomo);
    assert.equal(rNestedHomo.changed, true);
  });

  it("keeps allSettled arrays with mixed nested contracts verbatim", () => {
    const settledNestedMixed = JSON.stringify([
      { status: "fulfilled", value: [sampleBody] },
      { status: "fulfilled", value: [{ text: sampleBody }] },
    ]);
    const rSettledNestedMixed = distillCodemodeOutput(settledNestedMixed);
    assert.equal(rSettledNestedMixed.changed, false);
    assert.equal(rSettledNestedMixed.text, settledNestedMixed);
  });

  it("keeps allSettled arrays with mixed value and result envelopes verbatim", () => {
    const settledLabelMix = JSON.stringify([
      { status: "fulfilled", value: { name: "a", value: sampleBody } },
      { status: "fulfilled", value: { name: "b", result: sampleBody } },
    ]);
    const rSettledLabelMix = distillCodemodeOutput(settledLabelMix);
    assert.equal(rSettledLabelMix.changed, false);
    assert.equal(rSettledLabelMix.text, settledLabelMix);
  });

  it("distinguishes a fulfilled rejection-marker string from a rejected result", () => {
    const fulfilledBracket = distillCodemodeOutput(
      JSON.stringify([
        { status: "fulfilled", value: sampleBody },
        { status: "fulfilled", value: `[1 rejected]\n${sampleBody}` },
      ]),
    );
    const actualRejected = distillCodemodeOutput(
      JSON.stringify([
        { status: "fulfilled", value: sampleBody },
        { status: "rejected", reason: sampleBody },
      ]),
    );
    assert.equal(fulfilledBracket.changed, true);
    assert.equal(actualRejected.changed, true);
    assert.notEqual(fulfilledBracket.text, actualRejected.text);
    assert.ok(fulfilledBracket.text.includes("[1]\n[1 rejected]\n"));
  });

  it("preserves wide ripgrep JSON matches in embedded shell output", () => {
    const rgJsonLine = JSON.stringify({
      type: "match",
      data: {
        path: { text: "wide" },
        lines: { text: `${"x".repeat(4096)}hit\n` },
        submatches: [{ match: { text: "hit" }, start: 4096, end: 4099 }],
      },
    });
    const rEmbeddedRgJson = distillCodemodeOutput(
      JSON.stringify({
        output: `${rgJsonLine}\n`,
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 1,
      }),
      { spillBatch: createSpillBatch("codemode-shell", suiteSpillDir) },
    );
    assert.ok(rEmbeddedRgJson.text.includes(`${"x".repeat(4096)}hit`));
  });

  it("keeps mixed direct and nested allSettled envelopes verbatim", () => {
    const nestedSettledMix = JSON.stringify([
      { status: "fulfilled", value: sampleBody },
      { status: "fulfilled", value: { status: "fulfilled", value: sampleBody } },
    ]);
    const rNestedSettledMix = distillCodemodeOutput(nestedSettledMix);
    assert.equal(rNestedSettledMix.changed, false);
    assert.equal(rNestedSettledMix.text, nestedSettledMix);
  });

  it("keeps shell envelopes with a lone surrogate verbatim", () => {
    const loneSurrogateEnv = JSON.stringify({
      output: `before\n${"x".repeat(2500)}\uD800${"x".repeat(2500)}\nafter`,
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 1,
    });
    const rLoneSurr = distillCodemodeOutput(loneSurrogateEnv, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rLoneSurr.changed, false);
    assert.equal(rLoneSurr.text, loneSurrogateEnv);
  });

  it("preserves wide NUL-delimited Git grep matches in embedded shell output", () => {
    const nulGitGrepEnv = JSON.stringify({
      output: `wide\x001:${"x".repeat(4096)}hit\n`,
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 1,
    });
    const rNulEnv = distillCodemodeOutput(nulGitGrepEnv, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.ok(rNulEnv.text.includes(`${"x".repeat(4096)}hit`));
  });

  it("preserves wide key-sorted ripgrep JSON matches in embedded shell output", () => {
    const sortedRgJsonLine = JSON.stringify({
      data: {
        lines: { text: `${"x".repeat(4096)}hit\n` },
        path: { text: "wide" },
        submatches: [{ end: 4099, match: { text: "hit" }, start: 4096 }],
      },
      type: "match",
    });
    const rSortedRg = distillCodemodeOutput(
      JSON.stringify({
        output: `${sortedRgJsonLine}\n`,
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 1,
      }),
      { spillBatch: createSpillBatch("codemode-shell", suiteSpillDir) },
    );
    assert.ok(rSortedRg.text.includes(`${"x".repeat(4096)}hit`));
  });

  it("keeps shell metadata with a lone surrogate escaped in JSON", () => {
    const badMetaSurr = JSON.stringify({
      output: sampleBody,
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 1,
      full_output_error: "\uD800",
    });
    const rBadMetaSurr = distillCodemodeOutput(badMetaSurr, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rBadMetaSurr.changed, false);
    assert.equal(rBadMetaSurr.text.isWellFormed(), true);
  });

  it("keeps rejection reasons with a lone surrogate escaped in JSON", () => {
    const badRejSurr = JSON.stringify([
      { status: "fulfilled", value: sampleBody },
      { status: "rejected", reason: "bad\n\uD800\n" },
    ]);
    const rBadRejSurr = distillCodemodeOutput(badRejSurr, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rBadRejSurr.changed, false);
    assert.equal(rBadRejSurr.text.isWellFormed(), true);
  });

  it("preserves wide ripgrep JSON with a spaced type property in embedded shell output", () => {
    const spacedRgJsonLine = `{"data":{"lines":{"text":"${"x".repeat(4096)}hit\\n"},"path":{"text":"wide"},"submatches":[{"end":4099,"match":{"text":"hit"},"start":4096}]},"type" : "match"}`;
    const rSpacedRg = distillCodemodeOutput(
      JSON.stringify({
        output: `${spacedRgJsonLine}\n`,
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 1,
      }),
      { spillBatch: createSpillBatch("codemode-shell", suiteSpillDir) },
    );
    assert.ok(rSpacedRg.text.includes(`${"x".repeat(4096)}hit`));
  });

  it("distills an unwrapped Ninja transcript that starts with a progress line", () => {
    const ninjaTranscript = Array.from(
      { length: 40 },
      (_, i) => `[${i + 1}/40] Building target${i}`,
    ).join("\n");
    const rNinja = distillCodemodeOutput(ninjaTranscript, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rNinja.changed, true);
    assert.ok(rNinja.stages.includes("codemode_shell_distill"));
    assert.ok(rNinja.text.includes("39 build progress lines collapsed"));
  });

  it("keeps the trailing newline of the final plain-text chunk", () => {
    const twoChunks = `==> text 1/2 <==\n${jMulti}\n==> text 2/2 <==\nfoo\n`;
    const rTwoChunks = distillCodemodeOutput(twoChunks, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rTwoChunks.changed, true);
    assert.ok(
      rTwoChunks.text.endsWith("==> text 2/2 <==\nfoo\n"),
      `lost trailing newline:\n${JSON.stringify(rTwoChunks.text.slice(-30))}`,
    );
  });

  it("unwraps an all-rejected Promise.allSettled array", () => {
    const allRejected = JSON.stringify([
      { status: "rejected", reason: "line\n".repeat(40) },
      { status: "rejected", reason: "line\n".repeat(40) },
    ]);
    const rAllRej = distillCodemodeOutput(allRejected, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rAllRej.changed, true);
    assert.ok(rAllRej.text.includes("[0 rejected]") && rAllRej.text.includes("[1 rejected]"));
  });

  it("keeps U+2028-delimited markers inside JSON strings", () => {
    const fakeMarkerJson = JSON.stringify({ custom: "foo\u2028==> text 3/3 <==\u2028bar" });
    const rFakeMarker = distillCodemodeOutput(
      `==> text 1/2 <==\n${jMulti}\n==> text 2/2 <==\n${fakeMarkerJson}`,
      { spillBatch: createSpillBatch("codemode-shell", suiteSpillDir) },
    );
    assert.equal(rFakeMarker.changed, true);
    const secondChunk = rFakeMarker.text.split("==> text 2/2 <==\n")[1];
    assert.deepEqual(JSON.parse(secondChunk), { custom: "foo\u2028==> text 3/3 <==\u2028bar" });
  });

  it("keeps a literal chunk transcript after a prose preface verbatim", () => {
    const preText = `Example transcript follows\n==> text 1/2 <==\n${jMulti}\n==> text 2/2 <==\n${jMulti}`;
    const rPre = distillCodemodeOutput(preText, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rPre.changed, false);
    assert.equal(rPre.text, preText);
  });

  it("keeps chunk transcripts with inconsistent marker counts verbatim", () => {
    const inconsMarkers = [
      "==> text 1/2 <==",
      "example transcript follows",
      "==> text 99/99 <==",
      jMulti,
      "==> text 2/2 <==",
      "ordinary text",
    ].join("\n");
    assert.equal(
      distillCodemodeOutput(inconsMarkers, {
        spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
      }).changed,
      false,
    );
  });

  it("does not treat nonbreaking spaces as JSON whitespace", () => {
    const nbspWrapped = `\u00a0${jMulti}\u00a0`;
    assert.equal(
      distillCodemodeOutput(nbspWrapped, {
        spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
      }).changed,
      false,
    );
  });

  it("keeps a trailer-like heading inside a non-final chunk verbatim", () => {
    const fakeTrailerChunk = [
      "==> text 1/2 <==",
      jMulti,
      "Script error: example heading",
      "==> text 2/2 <==",
      "ordinary text",
    ].join("\n");
    assert.equal(
      distillCodemodeOutput(fakeTrailerChunk, {
        spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
      }).changed,
      false,
    );
  });

  it("backs up the current shell body when full_output_path points to stale content", () => {
    const stalePath = join(suiteSpillDir, "stale-shell.log");
    writeFileSync(stalePath, "original shell bytes\n", "utf8");
    const transformedBody = `head\n${"a".repeat(3000)}UNIQUE_MIDDLE${"b".repeat(3000)}\nend`;
    const staleEnv = JSON.stringify({
      output: transformedBody,
      truncated: true,
      exit_code: 0,
      wall_time_seconds: 1,
      full_output_path: stalePath,
    });
    const rStale = distillCodemodeOutput(staleEnv, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
      maxLineChars: 1200,
    });
    assert.equal(rStale.changed, true);
    const spillMatch = /raw: ([^\]]+)\]/.exec(rStale.text);
    assert.ok(spillMatch, `expected new spill path:\n${rStale.text}`);
    assert.notEqual(
      spillMatch[1],
      stalePath,
      `raw backup should not point at stale full_output_path:\n${rStale.text}`,
    );
    assert.ok(readFileSync(spillMatch[1], "utf8").includes("UNIQUE_MIDDLE"));
  });

  it("unwraps a JSON body followed by a Pi image-save notice", () => {
    const path = join(suiteSpillDir, "reports (draft)", "plot (west).png");
    const imgLabelTrailer = `\n[Image saved to ${path} (image/png, 68B)]`;
    const jsonWithImgLabel = `${JSON.stringify({ text: "hello world\n".repeat(100) })}${imgLabelTrailer}`;
    const rImgLabel = distillCodemodeOutput(jsonWithImgLabel, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rImgLabel.changed, true);
    assert.ok(rImgLabel.text.startsWith("hello world\nhello world\n"));
    assert.ok(rImgLabel.text.endsWith(imgLabelTrailer));
  });

  it("trims JSON with long interior whitespace in linear time", () => {
    const spacePadded = JSON.stringify({ text: `row\n${" ".repeat(48_000)}X\nend` });
    const tTrim = performance.now();
    const rTrim = distillCodemodeOutput(spacePadded, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.ok(
      performance.now() - tTrim < 100,
      "unwrapJsonBlock regressed to quadratic time on interior spaces",
    );
    assert.equal(rTrim.changed, true);
  });

  it("keeps the host preview when a spill file has different visible output", () => {
    const unrelatedPath = join(suiteSpillDir, "other.json");
    writeFileSync(
      unrelatedPath,
      JSON.stringify({ text: "UNRELATED first line\nsecond line\nthird line goes here" }),
      "utf8",
    );
    const mismatchedPreview = `Warning: truncated output\nCURRENT visible row\n[Full output: ${unrelatedPath}]`;
    const rMismatch = distillCodemodeOutput(mismatchedPreview, {
      fullOutputPath: unrelatedPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rMismatch.changed, false);
    assert.equal(rMismatch.stages.includes("codemode_spill_recover"), false);
    assert.ok(rMismatch.text.includes("CURRENT visible row"));
    assert.ok(!rMismatch.text.includes("UNRELATED first line"));
  });

  it("rejects a stale spill with matching preview edges but a different middle", () => {
    const wrongSpill = JSON.stringify({ text: `${previewEdge}WRONG${previewEdge}` });
    const wrongPath = join(suiteSpillDir, "wrong-middle.txt");
    writeFileSync(wrongPath, wrongSpill, "utf8");
    const rWrong = distillCodemodeOutput(makePiPreview(curBody, wrongPath), {
      fullOutputPath: wrongPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rWrong.stages.includes("codemode_spill_recover"), false);
    assert.ok(!rWrong.text.includes("WRONG"));
  });

  it("recovers spills whose payload ends with LF", () => {
    const lfBody = `${curBody}\n`;
    const lfPath = join(suiteSpillDir, "trailing-lf.txt");
    writeFileSync(lfPath, lfBody, "utf8");
    const rLf = distillCodemodeOutput(makePiPreview(lfBody, lfPath), {
      fullOutputPath: lfPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rLf.stages.includes("codemode_spill_recover"), true);
  });

  it("recovers spills containing literal token truncation markers", () => {
    const litMarkerBody = JSON.stringify({
      text: `…5 tokens truncated…\n${previewEdge}${"CURRENT".repeat(200)}${previewEdge}`,
    });
    const litPath = join(suiteSpillDir, "lit-marker.txt");
    writeFileSync(litPath, litMarkerBody, "utf8");
    const rLit = distillCodemodeOutput(makePiPreview(litMarkerBody, litPath), {
      fullOutputPath: litPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rLit.stages.includes("codemode_spill_recover"), true);
  });

  it("matches long blank-line preview edges in linear time", () => {
    const blankEdge = `A${"\n".repeat(20_000)}B`;
    const blankRaw = `${blankEdge}MIDDLE${blankEdge}`;
    const blankPath = join(suiteSpillDir, "blank-lines.txt");
    writeFileSync(blankPath, blankRaw, "utf8");
    const blankPreview = `Warning: truncated output (original token count: ${Math.ceil(blankRaw.length / 4)})\nTotal output lines: ${blankRaw.split("\n").length}\n\n${blankEdge}…2 tokens truncated…${blankEdge}\n\n[Full output: ${blankPath}]`;
    const tBlank = performance.now();
    distillCodemodeOutput(blankPreview, {
      fullOutputPath: blankPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.ok(
      performance.now() - tBlank < 100,
      "previewMatchesFullRaw regressed to quadratic on blank lines",
    );
  });

  it("rejects stale Unicode spills using Pi's UTF-16 token estimate", () => {
    const xBody = JSON.stringify({ text: `${previewEdge}${"X".repeat(3000)}${previewEdge}` });
    const unicodeWrong = JSON.stringify({
      text: `${previewEdge}${"錯".repeat(1200)}WRONG${previewEdge}`,
    });
    const unicodeWrongPath = join(suiteSpillDir, "unicode-wrong.txt");
    writeFileSync(unicodeWrongPath, unicodeWrong, "utf8");
    const rUniWrong = distillCodemodeOutput(makePiPreview(xBody, unicodeWrongPath), {
      fullOutputPath: unicodeWrongPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rUniWrong.stages.includes("codemode_spill_recover"), false);
    assert.ok(!rUniWrong.text.includes("WRONG"));
  });

  it("finds the host truncation delimiter next to a literal ellipsis marker", () => {
    const adjRaw = JSON.stringify({
      text: `${"x".repeat(19_981)}…truncated${"ab".repeat(900)}${"\n".repeat(12_000)}`,
    });
    const adjPath = join(suiteSpillDir, "adj-ellipsis.txt");
    writeFileSync(adjPath, adjRaw, "utf8");
    const rAdj = distillCodemodeOutput(makePiPreview(adjRaw, adjPath), {
      fullOutputPath: adjPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rAdj.stages.includes("codemode_spill_recover"), true);
  });

  it("recovers spills whose payload ends with CR before the host notice", () => {
    const crRaw = `${curBody}\r`;
    const crPath = join(suiteSpillDir, "trailing-cr.txt");
    writeFileSync(crPath, crRaw, "utf8");
    const rCr = distillCodemodeOutput(makePiPreview(crRaw, crPath), {
      fullOutputPath: crPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rCr.stages.includes("codemode_spill_recover"), true);
  });

  it("matches repeated literal truncation markers in linear time", () => {
    const repRaw = JSON.stringify({
      text: `${"…1 tokens truncated…".repeat(4000)}${"\n".repeat(40_000)}`,
    });
    const repPath = join(suiteSpillDir, "rep-markers.txt");
    writeFileSync(repPath, repRaw, "utf8");
    const repHead = repRaw.slice(0, 40_000);
    const repTail = repRaw.slice(-40_000);
    const repOmit = Math.ceil((repRaw.length - 80_000) / 4);
    const repPreview = `Warning: truncated output (original token count: ${Math.ceil(repRaw.length / 4)})\nTotal output lines: 1\n\n${repHead}…${repOmit} tokens truncated…${repTail}\n\n[Full output: ${repPath}]`;
    const tRep = performance.now();
    distillCodemodeOutput(repPreview, {
      fullOutputPath: repPath,
      callerMaxOutputTokens: 20_000,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.ok(
      performance.now() - tRep < 150,
      "repeated literal markers regressed to quadratic time",
    );
  });

  it("rejects a stale spill one UTF-16 unit longer across a token boundary", () => {
    const edgeNl = "\n".repeat(10_010);
    const exact40060 = JSON.stringify({ text: `${edgeNl}CURRENT${edgeNl}xx` });
    const stale40061 = JSON.stringify({ text: `${edgeNl}OBSOLETE${edgeNl}xx` });
    const stale40061Path = join(suiteSpillDir, "stale-40061.txt");
    writeFileSync(stale40061Path, stale40061, "utf8");
    const rExactCeil = distillCodemodeOutput(makePiPreview(exact40060, stale40061Path), {
      fullOutputPath: stale40061Path,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rExactCeil.stages.includes("codemode_spill_recover"), false);
    assert.ok(!rExactCeil.text.includes("OBSOLETE"));
  });

  it("keeps bare CR before the LF separating two chunks", () => {
    const crChunkInput = [
      "==> text 1/2 <==",
      "literal\r",
      "==> text 2/2 <==",
      JSON.stringify({ text: "hello world long payload\nline two here\nline three here" }),
    ].join("\n");
    const rCrChunk = distillCodemodeOutput(crChunkInput, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rCrChunk.changed, true);
    assert.ok(
      rCrChunk.text.includes("literal\r\n==> text 2/2 <=="),
      `bare CR lost from chunk 1:\n${JSON.stringify(rCrChunk.text)}`,
    );
  });

  it("recovers a preview whose head stops before an emoji surrogate pair", () => {
    const emojiEdgeBody = JSON.stringify({
      text: `${"a".repeat(19_989)}😀${"b".repeat(8)}${"\n".repeat(10_005)}`,
    });
    const emojiEdgePath = join(suiteSpillDir, "emoji-boundary.txt");
    writeFileSync(emojiEdgePath, emojiEdgeBody, "utf8");
    const rawHead20k = emojiEdgeBody.slice(0, 20_000);
    const safeHead =
      rawHead20k.charCodeAt(rawHead20k.length - 1) >= 0xd800 &&
      rawHead20k.charCodeAt(rawHead20k.length - 1) <= 0xdbff
        ? rawHead20k.slice(0, -1)
        : rawHead20k;
    const safeTail = emojiEdgeBody.slice(-20_000);
    const piOmitted = Math.ceil((emojiEdgeBody.length - 40_000) / 4);
    const emojiBoundaryPreview = `Warning: truncated output (original token count: ${Math.ceil(emojiEdgeBody.length / 4)})\nTotal output lines: 1\n\n${safeHead}…${piOmitted} tokens truncated…${safeTail}\n\n[Full output: ${emojiEdgePath} (read with offset/limit)]`;
    const rEmojiEdge = distillCodemodeOutput(emojiBoundaryPreview, {
      fullOutputPath: emojiEdgePath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(
      rEmojiEdge.stages.includes("codemode_spill_recover"),
      true,
      "valid emoji-boundary Pi preview must recover",
    );
  });

  it("rejects a stale spill whose line count differs from the preview", () => {
    const cur2Lines =
      `{"text":${" ".repeat(20_101)}${JSON.stringify(`RIGHT${"\n".repeat(10_020)}`)}}` + "\n";
    const stale3Lines =
      `{"text":${" ".repeat(20_100)}\n${JSON.stringify(`WRONG${"\n".repeat(10_020)}`)}}` + "\n";
    const stale3Path = join(suiteSpillDir, "stale-3lines.txt");
    writeFileSync(stale3Path, stale3Lines, "utf8");
    const rLineMismatch = distillCodemodeOutput(makePiPreview(cur2Lines, stale3Path), {
      fullOutputPath: stale3Path,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rLineMismatch.stages.includes("codemode_spill_recover"), false);
    assert.ok(!rLineMismatch.text.includes("WRONG"));
  });

  it("keeps CRLF between a transformed chunk and the next marker", () => {
    const crlfChunks = [
      "==> text 1/2 <==",
      JSON.stringify({ text: "first long payload\nsecond line\nthird line" }),
      "==> text 2/2 <==",
      "literal",
    ].join("\r\n");
    const rCrlfChunk = distillCodemodeOutput(crlfChunks, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rCrlfChunk.changed, true);
    assert.ok(
      rCrlfChunk.text.includes("third line\r\n==> text 2/2 <=="),
      `CRLF delimiter lost:\n${JSON.stringify(rCrlfChunk.text)}`,
    );
  });

  it("keeps a payload notice once and preserves the real trailing host notice", () => {
    const noticePayloadFull = [
      "==> text 1/2 <==",
      "line one\n[Full output: ./previous-run.log]\nend",
      "==> text 2/2 <==",
      JSON.stringify({ text: "\n".repeat(24_000) }),
    ].join("\n");
    const noticePayloadPath = join(suiteSpillDir, "payload-notice.txt");
    writeFileSync(noticePayloadPath, noticePayloadFull, "utf8");
    const rNoticePayload = distillCodemodeOutput(
      makePiPreview(noticePayloadFull, noticePayloadPath),
      {
        fullOutputPath: noticePayloadPath,
        spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
      },
    );
    assert.equal(rNoticePayload.stages.includes("codemode_spill_recover"), true);
    const payloadNoticeCount =
      rNoticePayload.text.split("[Full output: ./previous-run.log]").length - 1;
    assert.equal(
      payloadNoticeCount,
      1,
      `payload notice duplicated:\n${rNoticePayload.text.slice(-300)}`,
    );
    assert.ok(
      rNoticePayload.text.endsWith(`[Full output: ${noticePayloadPath} (read with offset/limit)]`),
    );
  });

  it("parses options JSON containing CR and ignores comments missing the space after //", () => {
    assert.equal(
      parseCallerMaxOutputTokens('// @options: {\r"max_output_tokens":20}\nreturn 1;'),
      20,
    );
    assert.equal(
      parseCallerMaxOutputTokens('//@options: {"max_output_tokens":0}\nreturn 1;'),
      undefined,
    );
  });

  it("keeps chunk markers inside console blocks with or without a plain-text header", () => {
    const consoleOnlyFakeMarkers = [
      "<console_output>",
      "==> text 1/2 <==",
      '{"text":"alpha line one\\nbeta line two\\ngamma line three"}',
      "==> text 2/2 <==",
      "end",
      "</console_output>",
    ].join("\n");
    const rConsoleFake = distillCodemodeOutput(consoleOnlyFakeMarkers, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rConsoleFake.changed, false);
    assert.equal(rConsoleFake.text, consoleOnlyFakeMarkers);

    const singleThenConsoleFake = `plain header\n${consoleOnlyFakeMarkers}`;
    const rSingleConsole = distillCodemodeOutput(singleThenConsoleFake, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rSingleConsole.changed, false);
    assert.equal(rSingleConsole.text, singleThenConsoleFake);
  });

  it("keeps an unterminated console block inside chunked text verbatim", () => {
    const unterminatedConsole = [
      "==> text 1/2 <==",
      "first",
      "<console_output>",
      "==> text 2/2 <==",
      '{"text":"first line long enough\\nsecond line\\nthird line"}',
    ].join("\n");
    const rUnterm = distillCodemodeOutput(unterminatedConsole, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rUnterm.changed, false);
    assert.equal(rUnterm.text, unterminatedConsole);
  });

  it("keeps a literal 1/1 chunk marker verbatim", () => {
    const literalOneOfOne =
      '==> text 1/1 <==\n{"text":"first line long enough\\nsecond line\\nthird line"}';
    const rOneOfOne = distillCodemodeOutput(literalOneOfOne, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rOneOfOne.changed, false);
    assert.equal(rOneOfOne.text, literalOneOfOne);
  });

  it("validates a preview with 64,000 chunks in linear time", () => {
    const manyChunks = Array.from(
      { length: 64_000 },
      (_, i) => `==> text ${i + 1}/64000 <==\nhello`,
    ).join("\n");
    const manyPath = join(suiteSpillDir, "many-chunks.txt");
    writeFileSync(manyPath, manyChunks, "utf8");
    const tMany0 = performance.now();
    const rMany = distillCodemodeOutput(makePiPreview(manyChunks, manyPath), {
      fullOutputPath: manyPath,
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    const elapsedMany = performance.now() - tMany0;
    assert.equal(rMany.changed, false);
    assert.ok(
      elapsedMany < 1000,
      `64k chunks validation took ${elapsedMany.toFixed(1)}ms (expected O(N) <1000ms)`,
    );
  });

  it("preserves ESC bytes inside an unknown-command shell envelope", () => {
    const escShellEnv = JSON.stringify({
      output: "literal \x1b[31mRED\x1b[0m message\nline two\nline three",
      exit_code: 0,
      truncated: false,
      wall_time_seconds: 0.01,
    });
    const rEscEnv = distillCodemodeOutput(escShellEnv, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.ok(
      rEscEnv.text.includes("literal \x1b[31mRED\x1b[0m message"),
      `unknown-command shell envelope silently stripped literal ESC:\n${JSON.stringify(rEscEnv.text)}`,
    );
  });

  it("keeps a lone 2/2 marker in a complete text-only result verbatim", () => {
    const loneTwoOfTwo = [
      "Script completed",
      "Wall time 0.1 seconds",
      "Output:",
      "",
      "==> text 2/2 <==",
      '{"text":"first line long enough\\nsecond line\\nthird line"}',
    ].join("\n");
    const rLone = distillCodemodeOutput(loneTwoOfTwo, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(rLone.changed, false);
    assert.equal(rLone.text, loneTwoOfTwo);
  });

  it("uses a nonzero shell exit code when deciding whether to fold Go subtest passes", () => {
    const subtestPass = "    --- PASS: TestExample/child (0.00s)";
    const output = [
      ...Array.from(
        { length: 12 },
        (_, i) => `=== RUN   TestRequest${i}\n--- PASS: TestRequest${i} (0.00s)`,
      ),
      "=== RUN   TestExample",
      "=== RUN   TestExample/child",
      "--- PASS: TestExample (0.00s)",
      subtestPass,
      "PASS",
      "ok  \texample.com/pkg\t0.01s",
    ].join("\n");
    const raw = JSON.stringify({ output, exit_code: 7, truncated: false, wall_time_seconds: 0.1 });
    const result = distillCodemodeOutput(raw, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.ok(result.stages.includes("codemode_shell_distill"));
    assert.match(result.text, /exit_code=7\b/);
    assert.ok(result.text.split("\n").includes(subtestPass));
  });

  it("keeps a marker sequence with inconsistent chunk totals verbatim", () => {
    const raw = `==> text 1/2 <==\n${jMulti}\n==> text 2/3 <==\n${jMulti}`;
    const result = distillCodemodeOutput(raw, {
      spillBatch: createSpillBatch("codemode-shell", suiteSpillDir),
    });
    assert.equal(result.changed, false);
    assert.equal(result.text, raw);
  });

  it("keeps a valid shell spill beside a raw shell chunk with a lone surrogate", (test) => {
    const spillDir = createTempDir(test, "pi-cm-spill-");
    const unsafe = noisyShell.replace("mod_0.o", "bad-\uD800.o");
    const raw = `==> text 1/2 <==\n${noisyShell}\n==> text 2/2 <==\n${unsafe}`;
    const result = distillCodemodeOutput(raw, {
      spillBatch: createSpillBatch("codemode-shell", spillDir),
    });
    const backup = /raw: ([^\]]+)\]/.exec(result.text);
    assert.ok(backup);
    assert.equal(readFileSync(backup[1], "utf8"), `=== embedded shell #1 ===\n${noisyShell}\n`);
    assert.ok(result.text.endsWith(unsafe));
  });
});
