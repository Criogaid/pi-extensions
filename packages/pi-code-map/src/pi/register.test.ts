import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import registerCodeMap from "../index.ts";
import { resolveEffectiveHashLen } from "./hash-len.ts";
import { checkError } from "./tool-fixture.testing.ts";

function createMockPi() {
  const tools = new Map<string, any>();
  const pi: any = {
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    on() {
      return () => {};
    },
  };
  return { pi, tools };
}

describe("registerCodeMap Pi adapter validation", () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let agent: string;
  before(() => {
    agent = mkdtempSync(join(tmpdir(), "pi-code-map-agent-"));
    process.env.PI_CODING_AGENT_DIR = agent;
  });
  after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agent, { recursive: true, force: true });
  });

  it("declares strict prefer constrainedSampling on all registered tools", () => {
    const { pi, tools } = createMockPi();
    registerCodeMap(pi);
    for (const name of ["locate", "outline", "read_slice"]) {
      const tool = tools.get(name);
      assert.ok(tool, `expected tool ${name}`);
      assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
      assert.equal(tool.parameters.additionalProperties, false);
    }
  });

  it("declares read-only, idempotent, closed-world annotations on all registered tools", () => {
    const { pi, tools } = createMockPi();
    registerCodeMap(pi);
    for (const name of ["locate", "outline", "read_slice"]) {
      const tool = tools.get(name);
      assert.ok(tool, `expected tool ${name}`);
      assert.deepEqual(
        tool.annotations,
        {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        name,
      );
    }
  });

  it("rejects arguments that exceed the registered schema after a tool_call hook", async (t) => {
    const { pi, tools } = createMockPi();
    const cwd = mkdtempSync(join(tmpdir(), "pi-code-map-hook-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "demo.ts"), "export const found = 1;\n");
    registerCodeMap(pi);

    const cases = [
      {
        name: "locate",
        args: { path: "demo.ts", queries: ["found"] },
        field: "queries",
        extra: Array<string>(11).fill("found"),
      },
      {
        name: "outline",
        args: { paths: ["demo.ts"] },
        field: "paths",
        extra: Array<string>(21).fill("demo.ts"),
      },
      {
        name: "read_slice",
        args: { files: [{ path: "demo.ts" }] },
        field: "files",
        extra: Array<{ path: string }>(13).fill({ path: "demo.ts" }),
      },
    ] as const;
    for (const { name, args, field, extra } of cases) {
      const tool = tools.get(name);
      const call = { type: "toolCall" as const, id: name, name, arguments: args };
      const validated: object = validateToolArguments(tool, call);
      // Pi's tool_call hooks can mutate validated arguments in place.
      Object.assign(validated, { [field]: extra });
      await assert.rejects(
        () =>
          tool.execute(name, validated, undefined, undefined, {
            cwd,
            isProjectTrusted: () => false,
          }),
        new RegExp(`Validation failed for tool "${name}":\\s+- ${field}:`),
      );
      Object.assign(validated, { [field]: extra.slice(0, 2) });
      const result = await tool.execute(name, validated, undefined, undefined, {
        cwd,
        isProjectTrusted: () => false,
      });
      assert.match(result.content[0].text, /demo\.ts/);
      assert.ok(Value.Check(tool.outputSchema, result.structuredContent));
      assert.ok(!("text" in result.structuredContent));
    }
  });

  it("describes line spans and the anchored row separator", () => {
    const { pi, tools } = createMockPi();
    registerCodeMap(pi);

    assert.match(tools.get("locate").description, /with line spans/);
    assert.match(tools.get("outline").description, /with line spans/);
    assert.match(tools.get("read_slice").description, /LINE#HASH§ edit anchors/);
  });

  it("summarizes direct source files in a directory alongside a regular outline", async () => {
    const { pi, tools } = createMockPi();
    const dir = mkdtempSync(join(tmpdir(), "pi-code-map-directory-"));
    try {
      mkdirSync(join(dir, "auth", "nested"), { recursive: true });
      writeFileSync(join(dir, "auth", "sessions.ts"), "export class Session { close() {} }\n");
      writeFileSync(join(dir, "auth", "login.ts"), "export function handleLogin() {}\n");
      writeFileSync(join(dir, "auth", "notes.txt"), "not code\n");
      writeFileSync(join(dir, "auth", "nested", "hidden.ts"), "export function hidden() {}\n");
      registerCodeMap(pi);
      const outline = tools.get("outline");
      const mixed = await outline.execute(
        "mixed-outline",
        { paths: ["auth", "auth/sessions.ts"] },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(mixed.isError, false);
      const [directory, file] = mixed.content[0].text.split("\n\n");
      assert.equal(
        directory,
        "auth · 2 source files\nlogin.ts  handleLogin [L1-L1]\nsessions.ts  Session [L1-L1]",
      );
      assert.match(file, /class Session\n {2}\[L1\] close\(\)/);
      assert.ok(Value.Check(outline.outputSchema, mixed.structuredContent));
      assert.deepEqual(mixed.structuredContent, {
        results: [
          {
            path: "auth",
            files: [
              { path: "auth/login.ts", symbols: [["handleLogin", 1, 1, "function"]] },
              { path: "auth/sessions.ts", symbols: [["Session", 1, 1, "class"]] },
            ],
          },
          {
            path: "auth/sessions.ts",
            symbols: [
              ["Session", 1, 1, "class", "class Session"],
              ["Session.close", 1, 1, "method", "close()", 1],
            ],
          },
        ],
      });
      const filtered = await outline.execute(
        "filtered-outline",
        { paths: ["auth"], filter: "handleLogin" },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.match(filtered.content[0].text, /login\.ts {2}handleLogin/);
      assert.doesNotMatch(filtered.content[0].text, /sessions\.ts/);
      assert.deepEqual(filtered.structuredContent.results[0].files, [
        mixed.structuredContent.results[0].files[0],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the last directory file omitted by the scan limit", async (t) => {
    const { pi, tools } = createMockPi();
    const dir = mkdtempSync(join(tmpdir(), "pi-code-map-directory-cap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (let i = 60; i >= 0; i--) {
      const suffix = String(i).padStart(2, "0");
      writeFileSync(join(dir, `file${suffix}.ts`), `const symbol${suffix} = 0;\n`);
    }
    registerCodeMap(pi);
    const result = await tools
      .get("outline")
      .execute("outline-cap", { paths: ["."] }, undefined, undefined, {
        cwd: dir,
        isProjectTrusted: () => false,
      });

    assert.equal(result.isError, false);
    const text = result.content[0].text;
    assert.match(text, /file59\.ts {2}symbol59/);
    assert.doesNotMatch(text, /file60\.ts/);
    assert.match(text, /1 files not scanned/);
    assert.ok(Array.isArray(result.structuredContent.results));
    const [directory] = result.structuredContent.results;
    assert.equal(directory.unscannedFiles, 1);
    assert.equal(directory.files.length, 60);
    assert.equal(directory.files.at(-1).path.replace(/^\.\//, ""), "file59.ts");
    assert.ok(!("omittedFiles" in directory || "truncated" in directory));
  });

  it("bundles directly referenced same-file declarations after all requested slices", async () => {
    const { pi, tools } = createMockPi();
    const dir = mkdtempSync(join(tmpdir(), "pi-code-map-local-"));
    try {
      writeFileSync(
        join(dir, "login.ts"),
        [
          "type RequestOptions = { id: string };",
          "",
          "function parseBody(input: RequestOptions) { return validate(input.id); }",
          "",
          "function validate(id: string) { return id; }",
          "",
          "function shadowed() { return 1; }",
          "",
          "export function handleLogin(input: RequestOptions, shadowed: () => number) {",
          "  return { id: parseBody(input), local: shadowed() };",
          "}",
          "",
          "export function handleSignup(input: RequestOptions) { return parseBody(input); }",
          "",
        ].join("\r\n"),
      );
      registerCodeMap(pi);
      const read = tools.get("read_slice");
      const result = await read.execute(
        "local-bundle",
        {
          files: [
            {
              path: "login.ts",
              symbols: ["handleSignup", "handleLogin"],
              bundle: "local",
              anchors: true,
            },
          ],
        },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(result.isError, false);
      const [primary, local] = result.content[0].text.split("=== LOCAL DEPENDENCIES ===");
      assert.match(primary, /export function handleLogin/);
      assert.match(primary, /export function handleSignup/);
      assert.match(local, /1#[0-9A-HJKMNP-TV-Z]+§type RequestOptions/);
      assert.match(local, /3#[0-9A-HJKMNP-TV-Z]+§function parseBody/);
      assert.equal(local.match(/§function parseBody/g)?.length, 1);
      assert.doesNotMatch(local, /function validate|function shadowed/);
      const direct = await read.execute(
        "local-overlap",
        {
          path: "login.ts",
          symbols: ["handleLogin"],
          ranges: [{ start: 3, end: 3 }],
          bundle: "local",
        },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(direct.content[0].text.match(/function parseBody/g)?.length, 1);
      assert.deepEqual(direct.structuredContent.files[0].dependencies, [
        {
          start: 1,
          text: "type RequestOptions = { id: string };",
          symbols: [["RequestOptions", 1, 1]],
        },
      ]);
      const invalid = await read.execute(
        "local-without-symbols",
        { path: "login.ts", ranges: [{ start: 3, end: 3 }], bundle: "local" },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0].text, /requires a non-empty symbols array/);
      checkError(invalid.structuredContent, "INVALID_ARGUMENTS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports multi-file read_slice batching and repo-scale locate tool through Pi adapter", async () => {
    const { pi, tools } = createMockPi();
    const dir = mkdtempSync(join(tmpdir(), "pi-code-map-batch-"));
    try {
      writeFileSync(join(dir, "a.ts"), "export function alpha() {\n  return 1;\n}\n");
      writeFileSync(
        join(dir, "b.ts"),
        'import { alpha } from "./a.ts";\nexport function beta() {\n  return alpha();\n}\n',
      );
      registerCodeMap(pi);

      const readSliceTool = tools.get("read_slice");
      const batchRes = await readSliceTool.execute(
        "b1",
        {
          files: [
            { path: "a.ts", symbols: ["alpha"], anchors: true },
            { path: "b.ts", symbols: ["beta"], anchors: false },
          ],
        },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(batchRes.isError, false);
      assert.match(batchRes.content[0].text, /1#[0-9A-HJKMNP-TV-Z]+§export function alpha/);
      assert.ok(batchRes.content[0].text.split("\n").includes("export function beta() {"));
      assert.ok(Value.Check(readSliceTool.outputSchema, batchRes.structuredContent));
      assert.deepEqual(batchRes.structuredContent, {
        files: [
          {
            path: "a.ts",
            slices: [
              {
                lines: [
                  ["1#RSCJ", "export function alpha() {"],
                  ["2#TKWD", "  return 1;"],
                  ["3#FNSZ", "}"],
                ],
                symbols: [["alpha", 1, 3]],
              },
            ],
          },
          {
            path: "b.ts",
            slices: [
              {
                start: 2,
                text: "export function beta() {\n  return alpha();\n}",
                symbols: [["beta", 2, 4]],
              },
            ],
          },
        ],
      });

      // Omitting symbols/ranges in files[] batch mode reads the whole file cleanly within water-filled budget.
      const wholeBatch = await readSliceTool.execute(
        "b2",
        { files: [{ path: "a.ts" }, { path: "b.ts" }] },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(wholeBatch.isError, false);
      assert.ok(wholeBatch.content[0].text.includes("export function alpha()"));
      assert.ok(wholeBatch.content[0].text.includes('import { alpha } from "./a.ts";'));

      // Mixing top-level path/symbols/ranges with files[] must return a structured error instead of silently dropping path.
      const mixedRes = await readSliceTool.execute(
        "b-mixed",
        { path: "a.ts", symbols: ["alpha"], files: [{ path: "b.ts" }] },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(mixedRes.isError, true);
      assert.ok(/cannot mix/i.test(mixedRes.content[0].text));
      checkError(mixedRes.structuredContent, "INVALID_ARGUMENTS");
      assert.ok(!("files" in mixedRes.structuredContent));

      const locateTool = tools.get("locate");
      const locRes = await locateTool.execute(
        "l1",
        { queries: ["alpha"], readDefs: true, anchors: false },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(locRes.isError, undefined);
      assert.ok(locRes.content[0].text.includes("a.ts [L1-3]"));
      assert.ok(locRes.content[0].text.includes("b.ts :: beta [L2-4]"));
      assert.ok(locRes.content[0].text.includes("=== DEFINITION BODIES ==="));
      assert.ok(Value.Check(locateTool.outputSchema, locRes.structuredContent));
      assert.partialDeepStrictEqual(locRes.details, {
        totalDefs: 1,
        totalRefs: 2,
        omittedBodies: 0,
        candidateFiles: 2,
      });
      assert.deepEqual(locRes.structuredContent.results[0].defs, [
        ["a.ts", ["alpha", 1, 3, "function", "function alpha()"], 0],
      ]);
      assert.deepEqual(locRes.structuredContent.bodies, [
        { path: "a.ts", start: 1, text: "export function alpha() {\n  return 1;\n}" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns structured isError on missing files, binary NUL files, and empty read_slice queries", async () => {
    const { pi, tools } = createMockPi();
    registerCodeMap(pi);
    const dir = mkdtempSync(join(tmpdir(), "pi-code-map-test-"));
    try {
      const binPath = join(dir, "bin.dat");
      writeFileSync(binPath, Buffer.from([0x61, 0x00, 0x62]));

      const readSliceTool = tools.get("read_slice");
      const missingRes = await readSliceTool.execute(
        "1",
        { path: "nope.ts", ranges: [{ start: 1, end: 2 }] },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(missingRes.isError, true);
      assert.ok(missingRes.content[0].text.includes("nope.ts"));
      checkError(missingRes.structuredContent, "PATH_NOT_FOUND");

      const binRes = await readSliceTool.execute(
        "2",
        { path: "bin.dat", ranges: [{ start: 1, end: 2 }] },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(binRes.isError, true);
      assert.ok(/binary|NUL/i.test(binRes.content[0].text));
      checkError(binRes.structuredContent, "UNSUPPORTED_TEXT");

      const emptyRes = await readSliceTool.execute("3", { path: "nope.ts" }, undefined, undefined, {
        cwd: dir,
        isProjectTrusted: () => false,
      });
      assert.equal(emptyRes.isError, true);
      checkError(emptyRes.structuredContent, "INVALID_ARGUMENTS");

      // Invalid UTF-8 bytes must be rejected with UNSUPPORTED_ENCODING instead of issuing replacement anchors.
      const badUtf8 = join(dir, "bad.txt");
      writeFileSync(badUtf8, Buffer.from([0x41, 0xff, 0x42]));
      const badRes = await readSliceTool.execute(
        "4",
        { path: "bad.txt", ranges: [{ start: 1, end: 1 }], anchors: true },
        undefined,
        undefined,
        { cwd: dir, isProjectTrusted: () => false },
      );
      assert.equal(badRes.isError, true);
      assert.ok(badRes.content[0].text.includes("UNSUPPORTED_ENCODING"));
      checkError(badRes.structuredContent, "UNSUPPORTED_ENCODING");

      // Project-level .pi/settings.json hashlineEdit.hashLen=6 must be honored (snapshotted per session),
      // file:// URLs with %20 spaces must resolve, and filenames with leading spaces must NOT be trimmed.
      const { mkdirSync } = await import("node:fs");
      const { pathToFileURL } = await import("node:url");
      const freshDir = mkdtempSync(join(tmpdir(), "pi-code-map-cfg-"));
      try {
        mkdirSync(join(freshDir, ".pi"), { recursive: true });
        writeFileSync(
          join(freshDir, ".pi", "settings.json"),
          JSON.stringify({ hashlineEdit: { hashLen: 6 } }),
        );
        const spaced = join(freshDir, "alpha beta.md");
        writeFileSync(spaced, "# Hello World\nbody\n");
        const leadingSpace = join(freshDir, " leading.md");
        writeFileSync(leadingSpace, "# Leading Space\n");

        const { pi: pi2, tools: tools2 } = createMockPi();
        registerCodeMap(pi2);
        const readSlice2 = tools2.get("read_slice");
        const trusted = { cwd: freshDir, isProjectTrusted: () => true };

        const urlRes = await readSlice2.execute(
          "5",
          { path: pathToFileURL(spaced).href, ranges: [{ start: 1, end: 1 }], anchors: true },
          undefined,
          undefined,
          trusted,
        );
        assert.equal(urlRes.isError, undefined);
        assert.match(urlRes.content[0].text, /1#[0-9A-HJKMNP-TV-Z]{6}§# Hello World/);

        // Leading space in filename must be preserved (never trimmed).
        const leadRes = await readSlice2.execute(
          "6",
          { path: " leading.md", ranges: [{ start: 1, end: 1 }] },
          undefined,
          undefined,
          trusted,
        );
        assert.equal(leadRes.isError, undefined);
        assert.ok(leadRes.content[0].text.includes("# Leading Space"));

        assert.equal(existsSync(join(freshDir, ".pi", "extensions")), false);
        assert.deepEqual(JSON.parse(readFileSync(join(freshDir, ".pi", "settings.json"), "utf8")), {
          hashlineEdit: { hashLen: 6 },
        });
        // Mid-session edits must not desync the snapshotted hashLen.
        writeFileSync(
          join(freshDir, ".pi", "settings.json"),
          JSON.stringify({ hashlineEdit: { hashLen: 2 } }),
        );
        const afterEditRes = await readSlice2.execute(
          "7",
          { path: " leading.md", ranges: [{ start: 1, end: 1 }], anchors: true },
          undefined,
          undefined,
          trusted,
        );
        assert.equal(afterEditRes.isError, undefined);
        assert.match(afterEditRes.content[0].text, /1#[0-9A-HJKMNP-TV-Z]{6}§# Leading Space/);
      } finally {
        rmSync(freshDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches pi-hashline-edit config precedence: project hashlineEdit:null resets to 4 and PI_CODING_AGENT_DIR expands ~", async () => {
    const pluginDir = "pi-hashline-edit";
    const fakeHome = mkdtempSync(join(tmpdir(), "pi-code-map-home-"));
    const prevHome = process.env.USERPROFILE;
    const prevHomeUnix = process.env.HOME;
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      mkdirSync(join(fakeHome, "custom-agent"), { recursive: true });
      writeFileSync(
        join(fakeHome, "custom-agent", "settings.json"),
        JSON.stringify({ hashlineEdit: { hashLen: 8 } }),
      );
      process.env.USERPROFILE = fakeHome;
      process.env.HOME = fakeHome;
      process.env.PI_CODING_AGENT_DIR = "~/custom-agent";

      // Without project config, expanded ~/custom-agent sets hashLen=8.
      const projNoCfg = join(fakeHome, "proj-inherit");
      mkdirSync(projNoCfg, { recursive: true });
      assert.equal(resolveEffectiveHashLen(projNoCfg), 8);
      assert.equal(existsSync(join(fakeHome, "custom-agent", "extensions")), false);
      const globalDir = join(fakeHome, "custom-agent", "extensions", pluginDir);
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "config.json"), JSON.stringify({ hashLen: 5 }));
      assert.equal(resolveEffectiveHashLen(projNoCfg), 5);

      // Project hashlineEdit: null replaces global config wholesale and falls back to default 4.
      const projNullCfg = join(fakeHome, "proj-null");
      mkdirSync(join(projNullCfg, ".pi"), { recursive: true });
      writeFileSync(
        join(projNullCfg, ".pi", "settings.json"),
        JSON.stringify({ hashlineEdit: null }),
      );
      assert.equal(resolveEffectiveHashLen(projNullCfg), 4);

      // Default extension entry registers synchronously (zero startup exec subprocess) and snapshots
      // effective workspace hashLen on `session_start` BEFORE any mid-session settings edit.
      const extWorkspace = join(fakeHome, "ext-workspace");
      const configDir = join(extWorkspace, ".pi", "extensions", pluginDir);
      mkdirSync(configDir, { recursive: true });
      const configFile = join(configDir, "config.json");
      const legacyFile = join(extWorkspace, ".pi", "settings.json");
      const legacy = JSON.stringify({ hashlineEdit: { hashLen: 3 } });
      writeFileSync(legacyFile, legacy);
      writeFileSync(configFile, JSON.stringify({ hashLen: 8 }));
      const trusted = { cwd: extWorkspace, isProjectTrusted: () => true };
      writeFileSync(join(extWorkspace, "sample.txt"), "hello world\n");

      const { default: loadCodeMap } = await import("../index.ts");
      const tools = new Map<string, any>();
      const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
      let execCalls = 0;
      const mockPi: any = {
        registerTool(def: any) {
          tools.set(def.name, def);
        },
        on(event: string, fn: (event: any, ctx: any) => void) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        async exec() {
          execCalls++;
          return {
            code: 0,
            killed: false,
            truncated: false,
            stdout: `${extWorkspace}\n`,
            stderr: "",
          };
        },
      };
      loadCodeMap(mockPi);
      assert.equal(execCalls, 0, "startup must not spawn an external exec process");
      for (const fn of handlers.get("session_start") ?? []) {
        fn({ type: "session_start", reason: "startup" }, trusted);
      }

      // Snapshot the new config before the first call even when the legacy file conflicts.
      writeFileSync(configFile, JSON.stringify({ hashLen: 2 }));
      const sliceRes = await tools
        .get("read_slice")
        .execute(
          "snap-1",
          { path: "sample.txt", ranges: [{ start: 1, end: 1 }], anchors: true },
          undefined,
          undefined,
          trusted,
        );
      assert.equal(sliceRes.isError, undefined);
      assert.match(sliceRes.content[0].text, /1#[0-9A-HJKMNP-TV-Z]{8}§hello world/);

      // A new session_start on the same workspace refreshes the snapshotted hashLen to 2.
      for (const fn of handlers.get("session_start") ?? []) {
        fn({ type: "session_start", reason: "new" }, trusted);
      }
      const nextSessionRes = await tools
        .get("read_slice")
        .execute(
          "snap-2",
          { path: "sample.txt", ranges: [{ start: 1, end: 1 }], anchors: true },
          undefined,
          undefined,
          trusted,
        );
      assert.equal(nextSessionRes.isError, undefined);
      assert.match(nextSessionRes.content[0].text, /1#[0-9A-HJKMNP-TV-Z]{2}§hello world/);
      assert.equal(readFileSync(legacyFile, "utf8"), legacy);
      assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { hashLen: 2 });

      writeFileSync(configFile, "{");
      const untrusted = { cwd: extWorkspace, isProjectTrusted: () => false };
      const globalSlice = await tools
        .get("read_slice")
        .execute(
          "untrusted",
          { path: "sample.txt", ranges: [{ start: 1, end: 1 }], anchors: true },
          undefined,
          undefined,
          untrusted,
        );
      assert.match(globalSlice.content[0].text, /1#[0-9A-HJKMNP-TV-Z]{5}§hello world/);
      assert.throws(() => resolveEffectiveHashLen(extWorkspace));
      for (const hashLen of [1, 9, 2.5, "4", null]) {
        writeFileSync(configFile, JSON.stringify({ hashLen }));
        assert.equal(
          resolveEffectiveHashLen(extWorkspace),
          4,
          `hashLen=${JSON.stringify(hashLen)}`,
        );
      }
      assert.equal(readFileSync(legacyFile, "utf8"), legacy);

      // Round-24: all three Pi tools reject immediately when given an aborted AbortSignal.
      writeFileSync(join(extWorkspace, "w.ts"), "const work = 1;\n");
      const aborted = AbortSignal.abort();
      await assert.rejects(
        () =>
          tools.get("locate").execute("ab-1", { queries: ["work"] }, aborted, undefined, {
            cwd: extWorkspace,
            isProjectTrusted: () => false,
          }),
        /aborted/i,
      );
      await assert.rejects(
        () =>
          tools.get("outline").execute("ab-2", { paths: ["w.ts"] }, aborted, undefined, {
            cwd: extWorkspace,
            isProjectTrusted: () => false,
          }),
        /aborted/i,
      );
      await assert.rejects(
        () =>
          tools
            .get("read_slice")
            .execute("ab-3", { path: "w.ts", symbols: ["work"] }, aborted, undefined, {
              cwd: extWorkspace,
              isProjectTrusted: () => false,
            }),
        /aborted/i,
      );
      await assert.rejects(
        () =>
          tools
            .get("read_slice")
            .execute("ab-4", { files: [{ path: "w.ts", symbols: ["work"] }] }, aborted, undefined, {
              cwd: extWorkspace,
              isProjectTrusted: () => false,
            }),
        /aborted/i,
      );
    } finally {
      if (prevHome === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevHome;
      if (prevHomeUnix === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeUnix;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

it("rejects shifted tuple slots, invalid source positions and negative body indices in registered schemas", () => {
  const { pi, tools } = createMockPi();
  registerCodeMap(pi);
  const file = (symbol: readonly unknown[]) => ({
    results: [{ path: "file.ts", symbols: [symbol] }],
  });
  const slice = (line: readonly unknown[]) => ({
    files: [{ path: "file.ts", slices: [{ lines: [line] }] }],
  });
  const def = (index: number) => ({
    results: [
      { query: "go", defs: [["file.ts", ["go", 1, 1, "function", "function go()"], index]] },
    ],
    bodies: [{ path: "file.ts", start: 1, text: "function go() {}" }],
  });
  for (const [name, valid, invalid] of [
    [
      "outline",
      file(["go", 1, 1, "function", "function go()"]),
      file(["go", 0, 1, "function", "function go()"]),
    ],
    ["outline", file(["C.go", 1, 1, "method", "go()", 1]), file(["C.go", 1, 1, "method", 1])],
    ["read_slice", slice(["1#15NH", "function go() {}"]), slice([1, "function go() {}"])],
    ["locate", def(0), def(-1)],
  ] as const) {
    const schema = tools.get(name).outputSchema;
    assert.ok(Value.Check(schema, valid), name + " must accept a valid tuple");
    assert.ok(!Value.Check(schema, invalid), name + " must reject the malformed tuple");
  }
});
