import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDistillState } from "./session-state.ts";
import { registerDistillStatsCommand } from "./commands/distill-stats.ts";

// spill.ts captures tmpdir() on first import. Use a long path to exercise notice budgets.
const root = mkdtempSync(join(tmpdir(), "pi-sd-hook-"));
after(() => rmSync(root, { recursive: true, force: true }));
const spillRoot = join(root, "nested-very-long-spill-directory-name-for-notice-length-check");
mkdirSync(spillRoot);
const previous = new Map<string, string | undefined>();
for (const key of ["TEMP", "TMP", "TMPDIR"]) {
  previous.set(key, process.env[key]);
  process.env[key] = spillRoot;
}
const { DEFAULT_SPILL_DIR: suiteSpillDir } = await import("../core/spill.ts");
for (const [key, value] of previous) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
assert.equal(suiteSpillDir, join(spillRoot, "pi-shell-distill"));
const { default: activate } = await import("../index.ts");
const { DEFAULT_MAX_LINE_CHARS, DEFAULT_MAX_DIFF_CHARS, distillShellOutput } = await import(
  "../core/shell-distill.ts"
);
const { createConfigReader } = await import("./config.ts");
const { registerToolResultDistill } = await import("./hooks/tool-result.ts");

function context(cwd: string): ExtensionContext {
  // The config reader only uses project trust and cwd.
  return { cwd, isProjectTrusted: () => true } as ExtensionContext;
}

function loadSettingsConfig(cwd: string) {
  return createConfigReader(createMockPi().pi)(context(cwd));
}

type Handler = (event: any, ctx?: any) => any;

function createMockPi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, any>();
  const pi: any = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
  };
  const emit = (event: string, payload: any) => {
    const list = handlers.get(event) ?? [];
    let last: any;
    for (const fn of list) last = fn(payload, context(root));
    return last;
  };
  return { pi, emit, commands };
}

function createTempDir(test: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createUnwritableSpillFixture(test: TestContext) {
  const tmpDir = createTempDir(test, "pi-sd-unwritable-");
  rmSync(suiteSpillDir, { recursive: true });
  writeFileSync(suiteSpillDir, "regular file");
  const { pi, emit } = createMockPi();
  activate(pi);
  return { emit, tmpDir };
}

function createLongSpillFixture(test: TestContext) {
  const tmpSpillDir = createTempDir(test, "pi-sd-r2-hook-");
  const { pi, emit } = createMockPi();
  const config = { ...loadSettingsConfig(root), maxLineChars: 512 };
  registerToolResultDistill(pi, createDistillState(), () => config);
  return { emit, tmpSpillDir, longSpillDir: suiteSpillDir };
}

const imgBlock = { type: "image", data: "AAAA", mimeType: "image/png" };
const chunkPayload = JSON.stringify({
  text: "one\ntwo\nthree repeated enough to cross forty bytes",
});
const scriptHeader = "Script completed\nWall time 0.1 seconds\nOutput:\n";
const checkpointLog = [...Array<string>(40).fill("checkpoint pending"), "checkpoint complete"].join(
  "\n",
);

function createAdvertisedSpillFixture(test: TestContext) {
  const tmpSpillDir = createTempDir(test, "pi-sd-r2-hook-");
  const grepSpillDir = suiteSpillDir;
  const { pi, emit } = createMockPi();
  activate(pi);
  const firstBash = emit("tool_result", {
    toolName: "bash",
    toolCallId: "b-r45-1",
    input: { command: "run-job" },
    content: [{ type: "text", text: checkpointLog }],
    isError: false,
  });
  assert.ok(firstBash);
  const spillPathMatch = /raw: ([^\]]+)\]/.exec(firstBash.content[0].text);
  assert.ok(spillPathMatch);
  const countBefore = readdirSync(grepSpillDir).length;
  return { tmpSpillDir, grepSpillDir, emitGrep: emit, spillPathMatch, countBefore };
}

const buildProgress = [
  ...Array.from({ length: 30 }, (_, i) => `[${i + 1}/100] Building CXX object a${i}.o`),
  "done",
].join("\n");
const cppBuildProgress = [
  ...Array.from({ length: 30 }, (_, i) => `[${i + 1}/100] Building CXX object f${i}.cpp.o`),
  "done",
].join("\n");
const debugJsonl = Array.from({ length: 20 }, (_, i) =>
  JSON.stringify({ level: "DEBUG", seq: i, msg: `trace event ${i}` }),
).join("\n");

describe("Pi hook integration", () => {
  beforeEach(() => {
    rmSync(suiteSpillDir, { recursive: true, force: true });
    mkdirSync(suiteSpillDir);
  });
  let isolatedAgentDir = "";
  let savedAgentDir: string | undefined;

  before(() => {
    isolatedAgentDir = mkdtempSync(join(tmpdir(), "pi-shell-distill-suite-"));
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
  });

  after(() => {
    if (savedAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    }
    rmSync(isolatedAgentDir, { recursive: true, force: true });
  });

  it("unwraps known codemode envelopes without truncating non-shell long lines by default", () => {
    const { pi, emit } = createMockPi();
    activate(pi);
    const output = [
      "report start",
      "A".repeat(1800) + "middle detail" + "B".repeat(1800),
      "report end",
    ].join("\n");
    const res = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-default",
      input: { code: "..." },
      content: [{ type: "text", text: JSON.stringify({ text: output }) }],
      isError: false,
    });

    assert.ok(res);
    assert.ok(res.content[0].text.includes("middle detail"));
    assert.equal(res.content[0].text, output);
  });

  it("leaves codemode output untouched when unwrapCodemode is disabled", () => {
    const output = [
      "report start",
      "A".repeat(1800) + "middle detail" + "B".repeat(1800),
      "report end",
    ].join("\n");
    const { pi: piOff, emit: emitOff } = createMockPi();
    const config = { ...loadSettingsConfig(root), unwrapCodemode: false };
    registerToolResultDistill(piOff, createDistillState(), () => config);
    const resOff = emitOff("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-off",
      input: { code: "..." },
      content: [{ type: "text", text: JSON.stringify({ text: output }) }],
      isError: false,
    });
    assert.equal(resOff, undefined);
  });

  it("passes raw shell output through to the calling codemode script", () => {
    const { pi, emit } = createMockPi();
    activate(pi);

    emit("tool_execution_start", { toolCallId: "cm-1", toolName: "codemode" });
    emit("tool_execution_start", {
      toolCallId: "cm-1/1",
      toolName: "bash",
      parentToolCallId: "cm-1",
    });

    const nestedRes = emit("tool_result", {
      toolName: "bash",
      toolCallId: "cm-1/1",
      parentToolCallId: "cm-1",
      input: { command: "ninja" },
      content: [{ type: "text", text: buildProgress }],
      structuredContent: {
        output: buildProgress,
        exit_code: 0,
        truncated: false,
        wall_time_seconds: 1.0,
      },
      isError: false,
    });
    assert.equal(nestedRes, undefined);

    emit("tool_execution_end", { toolCallId: "cm-1/1", toolName: "bash" });
    emit("tool_execution_end", { toolCallId: "cm-1", toolName: "codemode" });
  });

  it("distills top-level codemode shell output while preserving the standalone header and updating stats", async () => {
    const { pi, emit, commands } = createMockPi();
    activate(pi);

    emit("tool_execution_start", { toolCallId: "cm-1", toolName: "codemode" });

    const cmText = [
      "Script completed\nWall time 1.1 seconds\nOutput:\n",
      JSON.stringify({
        i: 0,
        result: { output: buildProgress, exit_code: 0, truncated: false, wall_time_seconds: 0.1 },
      }),
    ];
    const topRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-1",
      input: { code: "..." },
      content: cmText.map((t) => ({ type: "text", text: t })),
      isError: false,
    });
    emit("tool_execution_end", { toolCallId: "cm-1", toolName: "codemode" });

    assert.ok(topRes);
    // Standalone Pi codemode header block stays separate so `codemodeRenderers.renderResult` hides it.
    assert.equal(topRes.content.length, 2);
    assert.equal(topRes.content[0].text, "Script completed\nWall time 1.1 seconds\nOutput:\n");
    assert.ok(topRes.content[1].text.includes("build progress lines collapsed"));
    const notes: string[] = [];
    await commands.get("distill-stats").handler("", {
      ui: { notify: (message: string) => notes.push(message) },
    });
    assert.match(notes.join("\n"), /^codemode: 1\/1 distilled,/m);
  });

  it("distills direct bash and preserves structuredContent for Action Fusion then_run", () => {
    const { pi, emit } = createMockPi();
    activate(pi);

    emit("tool_execution_start", { toolCallId: "ed-1", toolName: "edit" });
    emit("tool_execution_start", {
      toolCallId: "ed-1/1",
      toolName: "bash",
      parentToolCallId: "ed-1",
    });

    const raw = [
      ...Array.from({ length: 25 }, (_, i) => `=== RUN   TestA${i}\n--- PASS: TestA${i} (0.00s)`),
      "PASS",
      "ok  \texample.com/pkg\t0.10s",
    ].join("\n");

    const res = emit("tool_result", {
      toolName: "bash",
      toolCallId: "ed-1/1",
      parentToolCallId: "ed-1",
      input: { command: "go test -v ./..." },
      content: [{ type: "text", text: raw }],
      structuredContent: { output: raw, exit_code: 0, truncated: false, wall_time_seconds: 0.1 },
      isError: false,
    });

    assert.ok(res);
    assert.ok(res.structuredContent);
    assert.equal(res.structuredContent.exit_code, 0);
    // Machine-readable structuredContent.output stays intact while display content is distilled.
    assert.equal(res.structuredContent.output, raw);
    assert.ok(res.content[0].text.includes("ok  \texample.com/pkg\t0.10s"));
    assert.ok(res.content[0].text.length < raw.length * 0.5);
  });

  it("never inflates short PowerShell CRLF outputs with a distillation notice", () => {
    const { pi, emit } = createMockPi();
    const state = createDistillState();
    const { stats } = state;
    registerToolResultDistill(pi, state, createConfigReader(pi));
    const res = emit("tool_result", {
      toolName: "powershell",
      toolCallId: "ps-short",
      input: { command: "Write-Output 'OK'" },
      content: [{ type: "text", text: "OK\r\n" }],
      isError: false,
    });
    assert.ok(res);
    assert.equal(res.content[0].text, "OK\n");
    assert.equal(stats.byTool.powershell.distilledChars, 3);
  });

  it("keeps codemode membership even if parent codemode ends before child bash returns", () => {
    const { pi, emit } = createMockPi();
    activate(pi);

    emit("tool_execution_start", { toolCallId: "cm-cancel", toolName: "codemode" });
    emit("tool_execution_start", {
      toolCallId: "cm-cancel/1",
      toolName: "bash",
      parentToolCallId: "cm-cancel",
    });
    // Parent codemode finishes first on cancellation.
    emit("tool_execution_end", { toolCallId: "cm-cancel", toolName: "codemode" });

    const lateChild = emit("tool_result", {
      toolName: "bash",
      toolCallId: "cm-cancel/1",
      parentToolCallId: "cm-cancel",
      input: { command: "ninja" },
      content: [{ type: "text", text: buildProgress }],
      isError: false,
    });
    assert.equal(lateChild, undefined);
  });

  it("leaves lossy shell output verbatim when the spill directory is a regular file", (test) => {
    const { emit } = createUnwritableSpillFixture(test);
    const abortedRes = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-unwritable",
      input: { command: "ninja" },
      content: [{ type: "text", text: cppBuildProgress }],
      isError: false,
    });
    assert.equal(abortedRes, undefined);
  });

  it("rejects missing and directory fullOutputPath values when no spill can be written", (test) => {
    const { emit, tmpDir } = createUnwritableSpillFixture(test);
    const badFullPathRes = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-bad-fullpath",
      input: { command: "ninja" },
      content: [{ type: "text", text: cppBuildProgress }],
      details: { fullOutputPath: join(tmpDir, "does-not-exist.log") },
      isError: false,
    });
    assert.equal(badFullPathRes, undefined);

    const dirFullPathRes = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-dir-fullpath",
      input: { command: "ninja" },
      content: [{ type: "text", text: cppBuildProgress }],
      details: { fullOutputPath: tmpDir },
      isError: false,
    });
    assert.equal(dirFullPathRes, undefined);
  });

  it("preserves the image block order while unwrapping adjacent codemode text", (test) => {
    const { emit } = createUnwritableSpillFixture(test);
    const wrappedAfterImg = JSON.stringify({
      i: 0,
      result: "line 1\nline 2\nline 3\nline 4",
    });
    const cmRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-img",
      input: { code: "..." },
      content: [
        {
          type: "text",
          text: "Script completed\nWall time 0.1 seconds\nOutput:\n[Image saved: /tmp/a.png]\n",
        },
        imgBlock,
        { type: "text", text: wrappedAfterImg },
      ],
      isError: false,
    });
    assert.ok(cmRes);
    assert.equal(cmRes.content.length, 3);
    assert.equal(cmRes.content[1], imgBlock);
    assert.ok(cmRes.content[0].text.includes("[Image saved: /tmp/a.png]"));
    assert.ok(cmRes.content[2].text.includes("line 1\nline 2"));
  });

  it("keeps the standalone Script completed header separate when unwrapping text on both sides of an image", () => {
    const { pi, emit } = createMockPi();
    activate(pi);
    const header = { type: "text", text: scriptHeader };
    const left = "one\ntwo\nthree repeated enough to cross forty bytes";
    const right = "four\nfive\nsix repeated enough to cross forty bytes";
    const result = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-header-image",
      input: { code: "..." },
      content: [
        header,
        { type: "text", text: JSON.stringify({ text: left }) },
        imgBlock,
        { type: "text", text: JSON.stringify({ text: right }) },
      ],
      isError: false,
    });
    assert.deepEqual(result.content, [
      header,
      { type: "text", text: left },
      imgBlock,
      { type: "text", text: right },
    ]);
  });

  it("writes one shared spill for codemode shell output separated by an image block", () => {
    const sharedSpillDir = suiteSpillDir;
    const { pi: piShared, emit: emitShared } = createMockPi();
    activate(piShared);
    const env1 = JSON.stringify({
      output: cppBuildProgress,
      exit_code: 0,
      truncated: false,
      wall_time_seconds: 0.1,
    });
    const env2 = JSON.stringify({
      output: cppBuildProgress.replaceAll("f", "g"),
      exit_code: 0,
      truncated: false,
      wall_time_seconds: 0.1,
    });
    const cmSharedRes = emitShared("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-img-shared",
      input: { code: "..." },
      content: [{ type: "text", text: env1 }, imgBlock, { type: "text", text: env2 }],
      isError: false,
    });
    assert.ok(cmSharedRes);
    assert.equal(
      readdirSync(sharedSpillDir).length,
      1,
      "expected 1 shared spill file across image boundary",
    );
  });

  it("spills raw backup when bare-CR progress overwrites discard lines", () => {
    const { pi, emit } = createMockPi();
    activate(pi);
    const raw =
      Array.from(
        { length: 40 },
        (_, i) => `downloading step ${String(i).padStart(2, "0")} 1234567890`,
      ).join("\r") + "\rcomplete\n";
    const res = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-cr",
      input: { command: "curl -O https://example.com/file.bin" },
      content: [{ type: "text", text: raw }],
      isError: false,
    });
    assert.ok(res);
    assert.ok(res.content[0].text.includes("complete"));
    assert.ok(res.content[0].text.includes("cr_overwrite"));
    assert.ok(res.content[0].text.includes("; raw: "));
  });

  it("preserves DEBUG JSONL from direct bash", () => {
    const { pi, emit } = createMockPi();
    activate(pi);

    const directRes = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-direct",
      input: { command: "cat debug.jsonl" },
      content: [{ type: "text", text: debugJsonl }],
      structuredContent: {
        output: debugJsonl,
        exit_code: 0,
        truncated: false,
        wall_time_seconds: 0.1,
      },
      isError: false,
    });
    assert.equal(directRes, undefined);
  });

  it("preserves repeated logs from bash nested directly under codemode", () => {
    const { pi, emit } = createMockPi();
    activate(pi);

    emit("tool_execution_start", { toolCallId: "cm-2", toolName: "codemode" });
    emit("tool_execution_start", {
      toolCallId: "cm-2/1",
      toolName: "bash",
      parentToolCallId: "cm-2",
    });
    const nested1 = emit("tool_result", {
      toolName: "bash",
      toolCallId: "cm-2/1",
      parentToolCallId: "cm-2",
      input: { command: "cat checkpoints.log" },
      content: [{ type: "text", text: checkpointLog }],
      structuredContent: {
        output: checkpointLog,
        exit_code: 0,
        truncated: false,
        wall_time_seconds: 0.1,
      },
      isError: false,
    });
    assert.equal(nested1, undefined);
  });

  it("preserves repeated logs from an edit then_run nested under codemode", () => {
    const { pi, emit } = createMockPi();
    activate(pi);

    emit("tool_execution_start", { toolCallId: "cm-2", toolName: "codemode" });
    emit("tool_execution_start", {
      toolCallId: "cm-2/2",
      toolName: "edit",
      parentToolCallId: "cm-2",
    });
    emit("tool_execution_start", {
      toolCallId: "cm-2/2/1",
      toolName: "bash",
      parentToolCallId: "cm-2/2",
    });
    const nested2 = emit("tool_result", {
      toolName: "bash",
      toolCallId: "cm-2/2/1",
      parentToolCallId: "cm-2/2",
      input: { command: "cat checkpoints.log" },
      content: [{ type: "text", text: checkpointLog }],
      structuredContent: {
        output: checkpointLog,
        exit_code: 0,
        truncated: false,
        wall_time_seconds: 0.1,
      },
      isError: false,
    });
    assert.equal(nested2, undefined);
  });

  describe("settings and stats with a temporary global agent config", () => {
    let fakeHome: string;
    let prevHome: string | undefined;
    let prevHomeUnix: string | undefined;
    let prevAgentDir: string | undefined;

    before(() => {
      fakeHome = mkdtempSync(join(tmpdir(), "pi-shell-distill-cfg-"));
      prevHome = process.env.USERPROFILE;
      prevHomeUnix = process.env.HOME;
      prevAgentDir = process.env.PI_CODING_AGENT_DIR;
      mkdirSync(join(fakeHome, "custom-agent"), { recursive: true });
      writeFileSync(
        join(fakeHome, "custom-agent", "settings.json"),
        JSON.stringify({ shellDistill: { unwrapCodemode: false, maxDiffChars: 4096 } }),
      );
      process.env.USERPROFILE = fakeHome;
      process.env.HOME = fakeHome;
      process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
    });

    after(() => {
      if (prevHome === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevHome;
      if (prevHomeUnix === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeUnix;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(fakeHome, { recursive: true, force: true });
    });

    it("expands a tilde in the global agent directory for projects without their own settings", () => {
      const projInherit = join(fakeHome, "proj-inherit");
      mkdirSync(projInherit, { recursive: true });
      assert.equal(loadSettingsConfig(projInherit).unwrapCodemode, false);
      assert.equal(loadSettingsConfig(projInherit).maxDiffChars, 4096);
    });

    it("uses project shellDistill settings in place of the global config", () => {
      const projOverride = join(fakeHome, "proj-override");
      mkdirSync(join(projOverride, ".pi"), { recursive: true });
      writeFileSync(
        join(projOverride, ".pi", "settings.json"),
        JSON.stringify({ shellDistill: { enabled: false } }),
      );
      assert.equal(loadSettingsConfig(projOverride).enabled, false);
      assert.equal(loadSettingsConfig(projOverride).unwrapCodemode, true);
      assert.equal(loadSettingsConfig(projOverride).maxDiffChars, DEFAULT_MAX_DIFF_CHARS);
    });

    it("resets global shellDistill settings when the project sets them to null", () => {
      const projNull = join(fakeHome, "proj-null");
      mkdirSync(join(projNull, ".pi"), { recursive: true });
      writeFileSync(join(projNull, ".pi", "settings.json"), JSON.stringify({ shellDistill: null }));
      assert.equal(loadSettingsConfig(projNull).unwrapCodemode, true);
      assert.equal(loadSettingsConfig(projNull).maxDiffChars, DEFAULT_MAX_DIFF_CHARS);
    });

    it("preserves invalid legacy settings while applying valid fields and default limits", () => {
      const cwd = join(fakeHome, "invalid");
      const dir = join(cwd, ".pi");
      mkdirSync(dir, { recursive: true });
      const legacy = join(dir, "settings.json");
      for (const invalid of [{ enabled: "false" }, { maxLineChars: 511 }, { unknown: true }]) {
        const raw = JSON.stringify({ shellDistill: { maxDiffChars: 1024, ...invalid } });
        writeFileSync(legacy, raw);
        const settings = loadSettingsConfig(cwd);
        assert.equal(settings.maxDiffChars, 1024);
        assert.equal(settings.enabled, true);
        assert.equal(settings.maxLineChars, DEFAULT_MAX_LINE_CHARS);
        assert.equal(readFileSync(legacy, "utf8"), raw);
        assert.deepEqual(readdirSync(dir), ["settings.json"]);
      }

      const configDir = join(dir, "extensions", "pi-shell-distill");
      mkdirSync(configDir, { recursive: true });
      const config = join(configDir, "config.json");
      const original = JSON.stringify({ shellDistill: { enabled: false } });
      writeFileSync(legacy, original);
      writeFileSync(config, JSON.stringify({ maxLineChars: 511, unwrapCodemode: false }));
      const settings = loadSettingsConfig(cwd);
      assert.equal(settings.maxLineChars, DEFAULT_MAX_LINE_CHARS);
      assert.equal(settings.unwrapCodemode, false);
      assert.equal(settings.enabled, true);
      assert.equal(settings.maxDiffChars, DEFAULT_MAX_DIFF_CHARS);
      assert.equal(readFileSync(legacy, "utf8"), original);
      writeFileSync(config, "{");
      assert.throws(() => loadSettingsConfig(cwd));
      assert.equal(readFileSync(config, "utf8"), "{");
    });

    it("formats output expansion as a positive percentage in distill-stats", async () => {
      const { pi, commands } = createMockPi();
      const { stats } = createDistillState();
      registerDistillStatsCommand(pi, stats);
      stats.byTool.codemode = {
        calls: 1,
        changedCalls: 1,
        originalChars: 200,
        distilledChars: 500,
      };
      const notes: string[] = [];
      await commands.get("distill-stats").handler("", {
        ui: { notify: (msg: string) => notes.push(msg) },
      });
      assert.equal(notes.length, 1);
      assert.ok(
        notes[0].includes("+150%"),
        `expected positive expansion formatting, got:\n${notes[0]}`,
      );
      assert.ok(!notes[0].includes("--"), `must never emit double minus:\n${notes[0]}`);
    });
  });

  it("does not write a direct bash spill when its notice would erase the savings", (test) => {
    const { emit } = createLongSpillFixture(test);
    const shortNoisy = [
      ...Array.from({ length: 7 }, (_, i) => `[${i + 1}/7] Building CXX object mod_${i}.o`),
      "Build finished OK — " + "s".repeat(380),
    ].join("\n");
    const coreCheck = distillShellOutput(shortNoisy, { command: "ninja" });
    assert.equal(
      coreCheck.changed,
      true,
      "fixture must pass core distillation to exercise the hook notice gate",
    );
    assert.equal(coreCheck.lossy, true);
    const aborted = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-small-lossy",
      input: { command: "ninja" },
      content: [{ type: "text", text: shortNoisy }],
      isError: false,
    });
    assert.equal(aborted, undefined);
    assert.equal(
      readdirSync(suiteSpillDir).length,
      0,
      "aborted direct bash distill must write zero spill files",
    );
  });

  it("leaves bash output alone when its verified backup notice exactly uses the savings", (test) => {
    const { emit, tmpSpillDir } = createLongSpillFixture(test);
    const raw = "x".repeat(744);
    const distilled = distillShellOutput(raw, { maxLineChars: 512 });
    assert.equal(distilled.lossy, true);
    const saved = raw.length - distilled.text.length;
    const percent = Math.round((saved / raw.length) * 100);
    const noticeWithoutPath = `\n[distilled ${distilled.stages.join("+")}: ${raw.length}→${distilled.text.length} chars (-${percent}%); raw: ]`;
    const hostPrefix = join(tmpSpillDir, "host-");
    const hostPath =
      hostPrefix +
      "x".repeat(saved - noticeWithoutPath.length - hostPrefix.length - ".log".length) +
      ".log";
    writeFileSync(hostPath, raw, "utf8");

    const result = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-notice-at-limit",
      input: { command: "run-build" },
      content: [{ type: "text", text: raw }],
      details: { fullOutputPath: hostPath },
      isError: false,
    });
    assert.equal(result, undefined);
  });

  it("forwards a failing then_run status when distilling PowerShell output", () => {
    const { pi, emit } = createMockPi();
    activate(pi);
    const passing = Array.from(
      { length: 12 },
      (_, i) => `PASS tests/integration/requests/request_${i}.test.js`,
    );
    const output = [
      ...passing,
      "FAIL tests/integration/upload.test.js",
      "Tests: 1 failed, 12 passed, 13 total",
    ].join("\n");
    const raw = `${output}\r\n\r\nCommand exited with code 1`;
    emit("tool_execution_start", { toolName: "edit", toolCallId: "ed-fail" });
    emit("tool_execution_start", {
      toolName: "powershell",
      toolCallId: "ed-fail/1",
      parentToolCallId: "ed-fail",
    });
    const result = emit("tool_result", {
      toolName: "powershell",
      toolCallId: "ed-fail/1",
      parentToolCallId: "ed-fail",
      input: { command: "npm test" },
      content: [{ type: "text", text: raw }],
      isError: true,
    });
    assert.equal(result, undefined);
  });

  it("applies maxLineChars to embedded codemode shell output", (test) => {
    const { emit, longSpillDir } = createLongSpillFixture(test);
    const longLinePayload = `line 1\n${"x".repeat(1800)}\nline 3`;
    const cmRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-wide-line",
      input: { code: "..." },
      content: [
        {
          type: "text",
          text: JSON.stringify({
            output: longLinePayload,
            exit_code: 0,
            truncated: false,
            wall_time_seconds: 0.1,
          }),
        },
      ],
      isError: false,
    });
    assert.ok(cmRes);
    const maxLine = Math.max(...cmRes.content[0].text.split("\n").map((l: string) => l.length));
    assert.ok(maxLine <= 512, `expected embedded codemode line <= 512 chars, got ${maxLine}`);
    assert.equal(readdirSync(longSpillDir).length, 1);
  });

  it("leaves codemode nested under batch untouched", (test) => {
    const { emit } = createLongSpillFixture(test);
    const nestedCodemode = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "batch-1/cm",
      parentToolCallId: "batch-1",
      input: { code: "..." },
      content: [{ type: "text", text: chunkPayload }],
      isError: false,
    });
    assert.equal(nestedCodemode, undefined);
  });

  it("leaves lossy bash output with a lone surrogate untouched even with a host backup", (test) => {
    const { emit, tmpSpillDir } = createLongSpillFixture(test);
    const loneSurr = `${"x".repeat(2500)}\uD800${"x".repeat(2500)}`;
    const hostBackup = join(tmpSpillDir, "host-full.log");
    writeFileSync(hostBackup, loneSurr, "utf8");
    const directSurrWithPath = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-surr-existing",
      input: { command: "echo test" },
      content: [{ type: "text", text: loneSurr }],
      details: { fullOutputPath: hostBackup },
      isError: false,
    });
    assert.equal(directSurrWithPath, undefined);
  });

  it("keeps the earlier valid codemode spill when a later block contains a lone surrogate", (test) => {
    const { emit, longSpillDir } = createLongSpillFixture(test);
    const mkTestBlock = (mid: string) =>
      `=== RUN   TestFoo\n${"x".repeat(2500)}${mid}${"x".repeat(2500)}`;
    const cmMultiSurr = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-multi-surr",
      input: { code: "..." },
      content: [
        { type: "text", text: mkTestBlock("A") },
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "text", text: mkTestBlock("\uD800") },
      ],
      isError: false,
    });
    assert.ok(cmMultiSurr);
    assert.ok(cmMultiSurr.content[0].text.includes("[distilled "));
    assert.equal(cmMultiSurr.content[2].text, mkTestBlock("\uD800"));
    const spillFiles = readdirSync(longSpillDir).map((f) =>
      readFileSync(join(longSpillDir, f), "utf8"),
    );
    assert.ok(
      spillFiles.every((c) => !c.includes("\uFFFD")),
      "spill files must never contain U+FFFD replacement chars",
    );
  });

  it("preserves structuredContent while unwrapping top-level codemode output", (test) => {
    const { emit } = createLongSpillFixture(test);
    const structuredPayload = { answer: 42 };
    const cmStructured = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-structured",
      input: { code: "..." },
      content: [{ type: "text", text: JSON.stringify("line\n".repeat(40)) }],
      structuredContent: structuredPayload,
      isError: false,
    });
    assert.ok(cmStructured);
    assert.deepEqual(cmStructured.structuredContent, structuredPayload);
    assert.ok(cmStructured.content[0].text.startsWith("line\nline\n"));
  });

  it("writes a fresh direct bash spill when the host backup does not contain the raw output", (test) => {
    const { emit, tmpSpillDir } = createLongSpillFixture(test);
    const staleHost = join(tmpSpillDir, "stale-host.log");
    writeFileSync(staleHost, "original shell bytes\n", "utf8");
    const directStaleRes = emit("tool_result", {
      toolName: "bash",
      toolCallId: "b-stale-host",
      input: { command: "ninja" },
      content: [{ type: "text", text: buildProgress }],
      details: { fullOutputPath: staleHost },
      isError: false,
    });
    assert.ok(directStaleRes);
    const directRawMatch = /raw: ([^\]]+)\]/.exec(directStaleRes.content[0].text);
    assert.ok(directRawMatch, `expected spill path:\n${directStaleRes.content[0].text}`);
    assert.notEqual(directRawMatch[1], staleHost);
    assert.equal(readFileSync(directRawMatch[1], "utf8"), buildProgress);
  });

  it("keeps a lone 2/2 marker after an image verbatim", (test) => {
    const { emit } = createLongSpillFixture(test);
    const loneImgRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-img-lone",
      input: { code: "..." },
      content: [
        { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: `==> text 2/2 <==\n${chunkPayload}` },
      ],
      isError: false,
    });
    assert.equal(loneImgRes, undefined, "image + lone 2/2 must stay verbatim");
  });

  it("unwraps numbered text chunks on either side of an image", (test) => {
    const { emit } = createLongSpillFixture(test);
    const genuineImgSplitRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-img-split",
      input: { code: "..." },
      content: [
        {
          type: "text",
          text: "Script completed\nWall time 0.1 seconds\nOutput:\n==> text 1/2 <==\nfirst",
        },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: `==> text 2/2 <==\n${chunkPayload}` },
      ],
      isError: false,
    });
    assert.ok(genuineImgSplitRes, "genuine 1/2 + image + 2/2 should unwrap");
    assert.ok(genuineImgSplitRes.content[2].text.includes("one\ntwo\nthree"));
  });

  it("keeps a Ninja transcript after an image and a lone 2/2 marker verbatim", (test) => {
    const { emit } = createLongSpillFixture(test);
    const build100 = Array.from(
      { length: 100 },
      (_, i) => `[${i + 1}/100] Building CXX object x${i}.o`,
    ).join("\n");
    const loneBuildRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-img-lone-build",
      input: { code: "..." },
      content: [
        { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: `==> text 2/2 <==\n${build100}` },
      ],
      isError: false,
    });
    assert.equal(loneBuildRes, undefined, "image + lone 2/2 build transcript must stay verbatim");
  });

  it("keeps zero-padded chunk markers after an image verbatim", (test) => {
    const { emit } = createLongSpillFixture(test);
    const zeroPadRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-zero-pad",
      input: { code: "..." },
      content: [
        { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        {
          type: "text",
          text: `==> text 01/02 <==\n${JSON.stringify({ text: "row\n".repeat(100) })}\n==> text 02/02 <==\n${JSON.stringify({ text: "row\n".repeat(100) })}`,
        },
      ],
      isError: false,
    });
    assert.equal(zeroPadRes, undefined, "zero-padded 01/02 markers must stay verbatim");
  });

  it("keeps a standalone header separate from image-split chunks", (test) => {
    const { emit } = createLongSpillFixture(test);
    const standaloneHdrSplit = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-hdr-split",
      input: { code: "..." },
      content: [
        { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
        { type: "text", text: "==> text 1/2 <==\nfirst" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: `==> text 2/2 <==\n${chunkPayload}` },
      ],
      isError: false,
    });
    assert.ok(standaloneHdrSplit);
    assert.equal(standaloneHdrSplit.content.length, 4);
    assert.equal(
      standaloneHdrSplit.content[0].text,
      "Script completed\nWall time 0.1 seconds\nOutput:\n",
    );
    assert.ok(standaloneHdrSplit.content[3].text.includes("one\ntwo\nthree"));
  });

  it("counts standalone header bytes against the spill recovery token budget", (test) => {
    const { emit, tmpSpillDir } = createLongSpillFixture(test);
    const r44Spill = join(tmpSpillDir, "r44-budget.txt");
    const r44Notice = `[Full output: ${r44Spill} (read with offset/limit)]`;
    const targetBodyBytes = 499 - (2 + r44Notice.length);
    const r44Text = "\x01".repeat(Math.max(10, targetBodyBytes - 2)) + "\n\n";
    const r44Full = JSON.stringify({ text: r44Text });
    writeFileSync(r44Spill, r44Full, "utf8");
    const r44PreviewBody = [
      `Warning: truncated output (original token count: ${Math.ceil(r44Full.length / 4)})`,
      "Total output lines: 1",
      "",
      `${r44Full.slice(0, 60)}…${Math.ceil((r44Full.length - 120) / 4)} tokens truncated…${r44Full.slice(-60)}`,
      "",
      r44Notice,
    ].join("\n");
    const r44BudgetRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-r44-budget",
      input: { code: '// @options: {"max_output_tokens": 500}\nreturn 1;' },
      content: [
        { type: "text", text: scriptHeader },
        { type: "text", text: r44PreviewBody },
      ],
      details: { fullOutputPath: r44Spill },
      isError: false,
    });
    assert.equal(
      r44BudgetRes,
      undefined,
      "standalone header + body exceeding 500 UTF-8 bytes must reject spill recovery",
    );
  });

  it("keeps chunk markers verbatim after a leading blank line", (test) => {
    const { emit } = createLongSpillFixture(test);
    const leadBlankRes = emit("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-r45-blank",
      input: { code: "..." },
      content: [
        { type: "text", text: scriptHeader },
        {
          type: "text",
          text: `\n==> text 1/2 <==\n${chunkPayload}\n==> text 2/2 <==\n${chunkPayload}`,
        },
      ],
      isError: false,
    });
    assert.equal(
      leadBlankRes,
      undefined,
      "leading blank line before ==> text 1/2 <== must stay verbatim",
    );
  });

  it("passes grep on an advertised raw spill through without a second spill", (test) => {
    const { emitGrep, grepSpillDir, spillPathMatch, countBefore } =
      createAdvertisedSpillFixture(test);
    const grepBack = emitGrep("tool_result", {
      toolName: "bash",
      toolCallId: "b-r45-2",
      input: { command: `grep checkpoint "${spillPathMatch[1]}"` },
      content: [{ type: "text", text: checkpointLog }],
      isError: false,
    });
    assert.equal(grepBack, undefined, "grep on advertised spill file must stay verbatim");
    assert.equal(
      readdirSync(grepSpillDir).length,
      countBefore,
      "grep on spill file must not create a second spill",
    );
  });

  it("passes grep on a cat process substitution reading a spill through without a second spill", (test) => {
    const { emitGrep, grepSpillDir, spillPathMatch, countBefore } =
      createAdvertisedSpillFixture(test);
    const procSubRes = emitGrep("tool_result", {
      toolName: "bash",
      toolCallId: "b-r46-procsub",
      input: { command: `grep checkpoint <(cat "${spillPathMatch[1]}")` },
      content: [{ type: "text", text: checkpointLog }],
      isError: false,
    });
    assert.equal(
      procSubRes,
      undefined,
      "process substitution reading spill file must stay verbatim",
    );
    assert.equal(readdirSync(grepSpillDir).length, countBefore);
  });

  it("keeps all records when codemode runs nested grep on a spill", (test) => {
    const { emitGrep, grepSpillDir, spillPathMatch, countBefore } =
      createAdvertisedSpillFixture(test);
    emitGrep("tool_execution_start", { toolCallId: "cm-r46", toolName: "codemode" });
    emitGrep("tool_execution_start", {
      toolCallId: "cm-r46/1",
      toolName: "bash",
      parentToolCallId: "cm-r46",
    });
    emitGrep("tool_result", {
      toolName: "bash",
      toolCallId: "cm-r46/1",
      parentToolCallId: "cm-r46",
      input: { command: `grep checkpoint "${spillPathMatch[1]}"` },
      content: [{ type: "text", text: checkpointLog }],
      isError: false,
    });
    emitGrep("tool_execution_end", { toolCallId: "cm-r46/1", toolName: "bash" });
    const cmSpillGrep = emitGrep("tool_result", {
      toolName: "codemode",
      toolCallId: "cm-r46",
      input: {
        code: `return await tools.bash({ command: 'grep checkpoint "${spillPathMatch[1]}"' });`,
      },
      content: [
        { type: "text", text: scriptHeader },
        {
          type: "text",
          text: JSON.stringify({
            output: checkpointLog,
            exit_code: 0,
            truncated: false,
            wall_time_seconds: 0.01,
          }),
        },
      ],
      isError: false,
    });
    emitGrep("tool_execution_end", { toolCallId: "cm-r46", toolName: "codemode" });
    assert.ok(cmSpillGrep);
    assert.equal(
      cmSpillGrep.content[1].text,
      `[exit_code=0 truncated=false wall_time_seconds=0.01]\n${checkpointLog}`,
    );
    assert.equal(
      readdirSync(grepSpillDir).length,
      countBefore,
      "codemode spill grep must not create a second spill",
    );
  });

  for (const command of ["cat x.log", "grep checkpoint x.log"]) {
    for (const depth of [1, 3]) {
      it(`unwraps ${command} output without folding at codemode depth ${depth}`, () => {
        const { pi, emit } = createMockPi();
        activate(pi);
        const root = "codemode-root";
        emit("tool_execution_start", { toolName: "codemode", toolCallId: root });
        let parent = root;
        for (let level = 1; level < depth; level++) {
          const toolCallId = `batch-${level}`;
          emit("tool_execution_start", { toolName: "batch", toolCallId, parentToolCallId: parent });
          parent = toolCallId;
        }
        const child = { toolName: "bash", toolCallId: "shell-child" };
        emit("tool_execution_start", { ...child, parentToolCallId: parent });
        const nested = emit("tool_result", {
          ...child,
          parentToolCallId: parent,
          input: { command },
          content: [{ type: "text", text: checkpointLog }],
          isError: false,
        });
        assert.equal(nested, undefined);
        emit("tool_execution_end", child);
        for (let level = depth - 1; level > 0; level--) {
          emit("tool_execution_end", { toolName: "batch", toolCallId: `batch-${level}` });
        }

        const shell = {
          output: checkpointLog,
          exit_code: 0,
          truncated: false,
          wall_time_seconds: 0.01,
        };
        const result = emit("tool_result", {
          toolName: "codemode",
          toolCallId: root,
          input: { code: `text(await tools.bash(${JSON.stringify({ command })}));` },
          content: [{ type: "text", text: scriptHeader + JSON.stringify(shell) }],
          isError: false,
        });
        assert.deepEqual(readdirSync(suiteSpillDir), []);
        assert.ok(result);
        assert.equal(
          result.content[0].text,
          `${scriptHeader}[exit_code=0 truncated=false wall_time_seconds=0.01]\n${checkpointLog}`,
        );
      });
    }
  }

  it("passes grep on a redirect-only process substitution reading a spill through", (test) => {
    const { emitGrep, spillPathMatch } = createAdvertisedSpillFixture(test);
    const redirSubRes = emitGrep("tool_result", {
      toolName: "bash",
      toolCallId: "b-r47-redirsub",
      input: { command: `grep checkpoint <(<"${spillPathMatch[1]}")` },
      content: [{ type: "text", text: checkpointLog }],
      isError: false,
    });
    assert.equal(redirSubRes, undefined, "<(<file) process substitution must stay verbatim");
  });

  it("passes grep on process substitution with an escaped parenthesis in the spill path through", (test) => {
    const tmpSpillDir = createTempDir(test, "pi-sd-r2-hook-");
    const parenDir = join(tmpSpillDir, "(logs");
    mkdirSync(parenDir, { recursive: true });
    const parenSpill = join(parenDir, "out.log");
    writeFileSync(parenSpill, checkpointLog, "utf8");
    const { pi: piParen, emit: emitParen } = createMockPi();
    activate(piParen);
    const advertised = emitParen("tool_result", {
      toolName: "bash",
      toolCallId: "b-r47-paren-source",
      input: { command: "run-job" },
      content: [{ type: "text", text: checkpointLog }],
      details: { fullOutputPath: parenSpill },
      isError: false,
    });
    assert.ok(advertised?.content[0].text.includes(parenSpill));
    const escParenPath = parenSpill.replace(/\\/g, "/").replace("(", "\\(");
    const parenRes = emitParen("tool_result", {
      toolName: "bash",
      toolCallId: "b-r47-paren",
      input: { command: `grep checkpoint <(cat ${escParenPath})` },
      content: [{ type: "text", text: checkpointLog }],
      isError: false,
    });
    assert.equal(
      parenRes,
      undefined,
      "escaped paren path in process substitution must stay verbatim",
    );
  });

  it("passes grep on an advertised external host backup through without a second spill", (test) => {
    const { tmpSpillDir, emitGrep, grepSpillDir, countBefore } = createAdvertisedSpillFixture(test);
    const extBackup = join(tmpSpillDir, "command-output.log");
    writeFileSync(extBackup, `earlier output\n${checkpointLog}\nlater output`, "utf8");
    const firstExt = emitGrep("tool_result", {
      toolName: "bash",
      toolCallId: "b-r47-ext1",
      input: { command: "run-ext-job" },
      content: [{ type: "text", text: checkpointLog }],
      details: { fullOutputPath: extBackup },
      isError: false,
    });
    assert.ok(firstExt?.content[0].text.includes(extBackup));
    const grepExt = emitGrep("tool_result", {
      toolName: "bash",
      toolCallId: "b-r47-ext2",
      input: { command: `grep checkpoint "${extBackup}"` },
      content: [{ type: "text", text: checkpointLog }],
      isError: false,
    });
    assert.equal(
      grepExt,
      undefined,
      "grepping an advertised external host backup must stay verbatim",
    );
    assert.equal(readdirSync(grepSpillDir).length, countBefore);
  });
});
