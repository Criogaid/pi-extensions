import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { runToolCall } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import { type ExtensionToolContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { wrapToolDefinitions } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js";
import { createCodemodeToolDefinition } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/tool.js";
import { record, setup } from "./tool-fixture.testing.ts";

function sandbox(t: TestContext) {
  const fixture = setup(t);
  const tools = wrapToolDefinitions([...fixture.tools.values()], () => fixture.ctx);
  const loadout = {
    declared: tools,
    registered: tools,
    callable: tools,
    getExposure: () => "direct" as const,
    getNamespace: () => undefined,
    getPromptGuidelines: (name: string) => fixture.tools.get(name)?.promptGuidelines ?? [],
  };
  const only = createCodemodeToolDefinition({ getMode: () => "only" });
  let counter = 0;
  const executeTool: ExtensionToolContext["executeTool"] = async (name, args, options) => {
    record(args);
    // Pi's sandbox delivers JSON objects. runToolCall handles schema validation and failed calls.
    const call: ToolCall = {
      type: "toolCall",
      id: "script/" + ++counter,
      name,
      arguments: args as ToolCall["arguments"],
    };
    return runToolCall(call, {
      tools,
      signal: options?.signal,
      context: { messages: [], tools },
      assistantMessage: {
        role: "assistant",
        content: [call],
        timestamp: 0,
        stopReason: "toolUse",
        api: "openai-responses",
        provider: "openai",
        model: "offline",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    });
  };
  // The CodeMode worker only needs the branch and nested tool runtime with models disabled.
  const ctx: ExtensionToolContext = {
    ...fixture.ctx,
    tools,
    executeTool,
    sessionManager: SessionManager.inMemory(fixture.cwd),
  };
  return {
    loadout,
    only,
    write: fixture.write,
    async script(code: string) {
      const result = await only.execute("script", { code }, undefined, undefined, ctx);
      const output = result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text);
      assert.ok(!result.isError, output.join("\n"));
      assert.match(output[0], /Script completed/);
      return output.slice(1).join("\n");
    },
  };
}

it("hides direct declarations in only mode and still runs nested calls through host validation", async (t) => {
  const { loadout, only, script, write } = sandbox(t);
  assert.deepEqual(only.prepareLoadout?.(loadout)?.hiddenDeclarations?.toSorted(), [
    "locate",
    "outline",
    "read_slice",
  ]);
  write("go.ts", "function go() {}");
  const output = await script(`
    const calls = await Promise.allSettled([
      tools.outline({paths:["go.ts"]}), tools.locate({queries:["go"]}),
      tools.read_slice({path:"go.ts",symbols:["go"]}), tools.outline({paths:[]}),
    ]);
    return JSON.stringify(calls.map(call => call.status));
  `);
  assert.deepEqual(JSON.parse(output), ["fulfilled", "fulfilled", "fulfilled", "rejected"]);
});

it("advertises the new result keys in direct summaries", (t) => {
  const { loadout } = sandbox(t);
  const normal = createCodemodeToolDefinition({ getMode: () => "on" });
  const descriptions = normal.prepareLoadout?.(loadout)?.descriptions;
  assert.ok(descriptions);
  for (const [name, key] of [
    ["outline", "results"],
    ["locate", "results"],
    ["read_slice", "files"],
  ]) {
    const summary = descriptions[name].split("resolves to").at(-1);
    assert.ok(summary, descriptions[name]);
    assert.ok(summary.includes(key), descriptions[name]);
    assert.doesNotMatch(
      summary,
      /\b(text|shownRanges|totalDefs|totalRefs|candidateFiles|succeeded)\b/,
    );
  }
});

for (const [name, patterns] of [
  [
    "outline",
    [
      /qualifiedName.*start.*end.*kind.*signature.*depth/i,
      /null.*depth/i,
      /omittedSymbols/,
      /unscannedFiles/,
    ],
  ],
  [
    "read_slice",
    [
      /anchor.*content/i,
      /CRLF.*CR.*split.*\\r\?\\n/i,
      /qualifiedName.*start.*end/i,
      /remainingDependencies/,
      /lineTooLong/,
    ],
  ],
  [
    "locate",
    [
      /path.*(?:symbol|qualifiedName).*bodyIndex/i,
      /0[- ]based|zero[- ]based|index(?:es)? (?:starts? )?(?:at |from )?0/i,
      /path.*enclosing.*line.*snippet/i,
      /qualifiedName.*start.*end.*kind.*signature/i,
      /anchor.*content/i,
      /CRLF.*CR.*split.*\\r\?\\n/i,
      /scanLimit/,
      /parseLimit/,
      /matchLimit/,
    ],
  ],
] as const) {
  it("explains tuple positions and limits in the sandbox api() for " + name, async (t) => {
    const { script } = sandbox(t);
    const declaration = await script('return await api("' + name + '")');
    const output = declaration.split("Promise<")[1];
    assert.ok(output, declaration);
    for (const pattern of patterns) assert.match(output, pattern);
    assert.match(output, /error/);
    assert.doesNotMatch(output, /shownRanges|totalDefs|totalRefs|candidateFiles/);
  });
}

it("passes outline paths, body indices and source ranges between tools in a real CodeMode script", async (t) => {
  const { write, script } = sandbox(t);
  write("sample.ts", "export function alpha() {\n  return 1;\n}\n");
  const output = await script(`
    const directory = (await tools.outline({paths:["."]})).results[0];
    const {path, symbols} = directory.files[0];
    const [query, start, end] = symbols[0];
    const found = await tools.locate({path, queries:[query], readDefs:true, anchors:true});
    const [file, symbol, index] = found.results[0].defs[0];
    const read = await tools.read_slice({path:file, ranges:[{start,end}], anchors:true});
    const lines = read.files[0].slices[0].lines;
    return JSON.stringify({name:symbol[0], index, lines, body:found.bodies[index].lines});
  `);
  const lines = [
    ["1#RSCJ", "export function alpha() {"],
    ["2#TKWD", "  return 1;"],
    ["3#FNSZ", "}"],
  ];
  assert.deepEqual(JSON.parse(output), { name: "alpha", index: 0, lines, body: lines });
});

it("resolves plugin errors as values in CodeMode even when isError is true", async (t) => {
  const { script } = sandbox(t);
  const output = await script(`
    const calls = await Promise.allSettled([
      tools.outline({paths:["missing.ts"]}), tools.locate({path:"missing.ts",queries:["go"]}),
      tools.read_slice({path:"missing.ts",symbols:["go"]}),
    ]);
    return JSON.stringify(calls.map(call => call.status === "fulfilled" ? call.value.error : String(call.reason)));
  `);
  assert.deepEqual(JSON.parse(output), ["PATH_NOT_FOUND", "PATH_NOT_FOUND", "PATH_NOT_FOUND"]);
});

it("keeps similar blocks distinct after a CRLF-aware caller normalizes plain slices and bodies", async (t) => {
  const { write, script } = sandbox(t);
  const first = "function a() {\r\r\n  return 1;\r\n}";
  const second = first.replace("\r\r\n", "\r\n");
  write("twins.ts", first + "\r\n" + second);
  const output = await script(`
    const path = "twins.ts";
    const found = await tools.locate({path, queries:["a"], include:"defs", readDefs:true, anchors:false});
    const slice = await tools.read_slice({path, ranges:[{start:1,end:3}], anchors:false});
    const anchored = await tools.read_slice({path, ranges:[{start:1,end:3}], anchors:true});
    const contents = anchored.files[0].slices[0].lines.map(([, content]) => content);
    return JSON.stringify({contents, text:slice.files[0].slices[0].text, bodies:found.bodies.map(b => b.text)});
  `);
  const { contents, text, bodies } = JSON.parse(output);
  assert.deepEqual(contents, ["function a() {\r", "  return 1;", "}"]);
  assert.deepEqual(text.split(/\r?\n/), contents);
  assert.equal(text, bodies[0]);
  assert.notEqual(bodies[0].replaceAll("\r\n", "\n"), bodies[1].replaceAll("\r\n", "\n"));
});
