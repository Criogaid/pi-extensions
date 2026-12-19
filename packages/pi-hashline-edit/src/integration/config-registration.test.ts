import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { withBuiltInRenderers } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/index.js";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import registerHashline from "../index.ts";
import { computeLineHash } from "../generated/line-hash.ts";
import { CONTEXT_SEPARATOR, ROW_SEPARATOR } from "../pi/anchor-format.ts";
import { callTool } from "../pi/tool-call.testing.ts";
import type { HashlineEditConfig } from "../pi/config.ts";
import { DEFAULT_CONFIG } from "../pi/tool-factories.testing.ts";
import { reportOf } from "../pi/report.ts";
import { formatByteSize } from "../pi/budgets.ts";
import { expectToolFailure } from "../pi/report-failure.testing.ts";
import { openTestSession, responseStream } from "../testing/session.testing.ts";

test("untrusted loader → ignore project overrides before and after binding, even for a shared cwd", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-trust-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const global = join(cwd, "agent");
  await mkdir(global);
  await mkdir(join(cwd, ".pi"));
  const project = join(cwd, ".pi", "settings.json");
  const projectConfig = join(cwd, ".pi", "extensions", "pi-hashline-edit", "config.json");
  const globalConfig = join(global, "extensions", "pi-hashline-edit", "config.json");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = global;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const open = (projectTrusted: boolean) =>
    openTestSession(t, {
      cwd,
      tools: ["write", "edit", "replace"],
      projectTrusted,
      configure: registerHashline,
    });
  const legacy = JSON.stringify({ hashlineEdit: { read: { defaultLimit: 2 } }, other: 1 });
  await writeFile(project, legacy);
  await writeFile(
    join(global, "settings.json"),
    JSON.stringify({ hashlineEdit: { enabled: false } }),
  );
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    const { session } = await open(false);
    assert.equal(session.getToolDefinition("replace"), undefined);
    assert.deepEqual(JSON.parse(await readFile(globalConfig, "utf8")), { enabled: false });
    await writeFile(globalConfig, JSON.stringify({ actionFusion: false }));
    await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
    await session.reload();
    const write = session.getToolDefinition("write");
    assert.ok(write?.prepareArguments && Type.IsObject(write.parameters));
    assert.ok(!("then_run" in write.parameters.properties));
    assert.equal(
      reads.mock.calls.some(({ arguments: [path] }) => path === project || path === projectConfig),
      false,
    );
    assert.equal(await readFile(project, "utf8"), legacy);
    await assert.rejects(readFile(projectConfig), { code: "ENOENT" });
    const trusted = await open(true);
    const trustedWrite = trusted.session.getToolDefinition("write");
    assert.ok(trustedWrite && Type.IsObject(trustedWrite.parameters));
    assert.ok("then_run" in trustedWrite.parameters.properties);
    assert.ok(reads.mock.calls.some(({ arguments: [path] }) => path === project));
    assert.deepEqual(JSON.parse(await readFile(projectConfig, "utf8")), {
      read: { defaultLimit: 2 },
    });
    assert.deepEqual(JSON.parse(await readFile(project, "utf8")), { other: 1 });
    assert.equal(session.getToolDefinition("write"), write);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("default tools include all Hashline overrides and the allowlist still applies", async (t) => {
  const { session } = await openTestSession(t, { configure: registerHashline });
  for (const name of ["read", "grep", "edit", "write", "replace"]) {
    assert.ok(session.getActiveToolNames().includes(name), `missing ${name}`);
    assert.ok(session.getToolDefinition(name)?.prepareArguments);
  }
  const limited = await openTestSession(t, { tools: ["read"], configure: registerHashline });
  assert.deepEqual(limited.session.getActiveToolNames(), ["read"]);
  assert.equal(limited.session.getToolDefinition("replace"), undefined);
});

test("registration preserves an earlier extension's read-only selection", async (t) => {
  const { session } = await openTestSession(t, {
    configure(pi) {
      pi.on("session_start", () => pi.setActiveTools(["read"]));
      registerHashline(pi);
    },
  });
  assert.deepEqual(session.getActiveToolNames(), ["read"]);
  assert.ok(session.getToolDefinition("read")?.prepareArguments);
});

test("registration keeps the transcript's selected tools, including a pending replace", async (t) => {
  const initial = ["read", "edit", "write", "grep", "replace"];
  for (const selected of [["read"], ["read", "edit", "write"], ["read", "replace"]]) {
    const { session } = await openTestSession(t, {
      configure: registerHashline,
      systemMessages: [
        {
          role: "system",
          content: "Initial selection",
          timestamp: 1,
          toolsAdded: initial.map((name) => ({
            name,
            description: name,
            parameters: Type.Object({}),
          })),
        },
        {
          role: "system",
          content: "",
          timestamp: 2,
          toolsRemoved: initial
            .filter((name) => !selected.includes(name))
            .map((name) => ({ name })),
        },
      ],
    });
    assert.deepEqual(session.getActiveToolNames(), selected);
    assert.ok(session.getToolDefinition("replace")?.prepareArguments);
  }
});

test("first install on a branch with built-in tools still activates the new replace tool", async (t) => {
  const initial = ["read", "bash", "edit", "write"];
  const { session } = await openTestSession(t, {
    configure: registerHashline,
    systemMessages: [
      {
        role: "system",
        content: "Built-in tools",
        timestamp: 1,
        toolsAdded: initial.map((name) => ({
          name,
          description: name,
          parameters: Type.Object({}),
        })),
      },
    ],
  });
  assert.deepEqual(session.getActiveToolNames(), [...initial, "replace"]);
});

for (const trigger of ["custom message", "concurrent prompts"] as const) {
  test(`headless reload → matching tools and prompt rules on first request for ${trigger}`, async (t) => {
    const { session, model } = await openTestSession(t, { configure: registerHashline });
    await session.reload();
    const seen: { prompt: string; tools: string[] }[] = [];
    session.agent.streamFunction = () => {
      seen.push({ prompt: session.systemPrompt, tools: session.getActiveToolNames() });
      return responseStream(model, { stopReason: "stop", content: [{ type: "text", text: "OK" }] });
    };
    if (trigger === "custom message") {
      await session.sendCustomMessage(
        { customType: "test", content: "Start", display: false },
        { triggerTurn: true },
      );
    } else {
      await Promise.all(
        ["first", "second"].map((text) => session.prompt(text, { streamingBehavior: "followUp" })),
      );
    }
    assert.ok(seen.length);
    for (const { tools, prompt } of seen) {
      for (const name of ["edit", "replace"]) {
        assert.ok(tools.includes(name));
        const definition = session.getToolDefinition(name);
        assert.ok(definition?.promptSnippet && prompt.includes(definition.promptSnippet), name);
        assert.ok(
          definition.promptGuidelines?.every((rule) => prompt.includes(rule)),
          name,
        );
      }
    }
  });
}

test("SDK cwd differs from process cwd → project settings and relative tools use the workspace", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hashline-目录 % & 😀-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settings = join(cwd, ".pi", "settings.json");
  await mkdir(join(cwd, ".pi"));
  await writeFile(settings, JSON.stringify({ hashlineEdit: { hashLen: 8, actionFusion: false } }));
  await writeFile(join(cwd, "workspace.txt"), "from the SDK workspace\n");
  const hostCwd = process.cwd();
  assert.notEqual(cwd, hostCwd);
  const { session } = await openTestSession(t, {
    cwd,
    configure: registerHashline,
  });
  await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
  const read = session.getToolDefinition("read");
  assert.ok(read);
  const result = await callTool(read, { path: "workspace.txt", anchors: true }, { ctx: { cwd } });
  const anchor = `1#${computeLineHash(1, "from the SDK workspace", 8)}`;
  assert.ok(
    result.content.some((block) => block.type === "text" && block.text.includes(anchor)),
    JSON.stringify(result.content),
  );
  const write = session.getToolDefinition("write");
  assert.ok(write && Type.IsObject(write.parameters));
  assert.ok(!("then_run" in write.parameters.properties));
  const written = await callTool(
    write,
    { path: "workspace.txt", content: "written\n", mode: "overwrite" },
    { ctx: { cwd } },
  );
  assert.equal(reportOf(written, "write")?.publication, "PUBLISHED");
  assert.equal(await readFile(join(cwd, "workspace.txt"), "utf8"), "written\n");

  initTheme("dark");
  const tui = new TuiMainScreen(new ProcessTerminal());
  tui.requestRender = () => {};
  const args = { path: "workspace.txt", steps: [{ action: "append", lines: ["more"] }] };
  const edit = session.getToolDefinition("edit");
  assert.ok(edit);
  const edited = await callTool(edit, args, { ctx: { cwd } });
  assert.equal(edited.isError, undefined);
  let replay: ToolExecutionComponent | undefined;
  await session.reload({
    beforeSessionStart: () => {
      const renderers = session.extensionRunner.resolveToolRenderers("edit", () =>
        withBuiltInRenderers("edit", session.getToolDefinition("edit")),
      );
      replay = new ToolExecutionComponent("edit", "restored", args, {}, renderers, tui, cwd);
      replay.setArgsComplete();
      replay.updateResult({ ...edited, isError: false });
      replay.render(100);
    },
  });
  assert.ok(session.getToolDefinition("edit")?.prepareArguments);
  assert.ok(replay);
  assert.match(stripVTControlCharacters(replay.render(100).join("\n")), /append ×1/);
  replay.setExpanded(true);
  assert.match(stripVTControlCharacters(replay.render(100).join("\n")), /more/);

  await writeFile(settings, JSON.stringify({ hashlineEdit: { enabled: true } }));
  await writeFile(
    join(cwd, ".pi", "extensions", "pi-hashline-edit", "config.json"),
    JSON.stringify({ enabled: false }),
  );
  await session.reload();
  assert.equal(session.getToolDefinition("replace"), undefined);
  const builtin = session.getToolDefinition("edit");
  assert.ok(builtin && Type.IsObject(builtin.parameters));
  assert.ok("edits" in builtin.parameters.properties);
  assert.equal(process.cwd(), hostCwd);
});

test("registered tools retain their configuration when another tool set is registered", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hashline-config-registration-"));
  try {
    const configDir = join(directory, ".pi", "extensions", "pi-hashline-edit");
    await mkdir(configDir, { recursive: true });
    const register = async (config: HashlineEditConfig) => {
      await writeFile(join(configDir, "config.json"), JSON.stringify(config));
      const { session } = await openTestSession(t, { cwd: directory, configure: registerHashline });
      const tools = new Map(
        session.extensionRunner
          .getAllRegisteredTools()
          .map(({ definition }) => [definition.name, definition]),
      );
      return { tools, config };
    };
    const registrations = [
      {
        ...(await register({
          ...DEFAULT_CONFIG,
          actionFusion: false,
          hashLen: 6,
          shiftRadius: 1,
          read: { defaultLimit: 1, maxKiB: 1 },
          grep: { ...DEFAULT_CONFIG.grep, defaultLimit: 1, defaultContext: 1 },
          replace: { regexTimeoutMs: 3_000 },
        })),
        expectedGrepLines: [1, 2, 3],
      },
      {
        ...(await register({
          ...DEFAULT_CONFIG,
          actionFusion: false,
          hashLen: 8,
          shiftRadius: 0,
          read: { defaultLimit: 2, maxKiB: 2 },
          grep: { ...DEFAULT_CONFIG.grep, defaultLimit: 2, defaultContext: 0 },
          replace: { regexTimeoutMs: 3_500 },
        })),
        expectedGrepLines: [2, 6],
      },
    ];

    for (const { tools, config, expectedGrepLines } of registrations) {
      const { hashLen, shiftRadius, read, grep, replace } = config;
      for (const name of ["read", "grep", "edit"] as const) {
        await t.test(`${name} retains the registered hash length ${hashLen}`, async () => {
          const tool = tools.get(name);
          assert.ok(tool);
          const path = `${hashLen}-${name}.txt`;
          await writeFile(join(directory, path), "before\n");
          const params = {
            read: { path, anchors: true },
            grep: { path, pattern: "before", literal: true, anchors: true },
            edit: {
              path,
              steps: [
                {
                  action: "replace",
                  anchor: `1#${computeLineHash(1, "before", hashLen)}`,
                  lines: ["after"],
                },
              ],
            },
          }[name];
          const result = await callTool(tool, params);
          assert.equal(result.content[0].type, "text");
          const expected = name === "edit" ? "after" : "before";
          if (name === "edit") {
            assert.equal(result.isError, undefined);
          } else {
            const anchor = `1#${computeLineHash(1, expected, hashLen)}`;
            assert.match(result.content[0].text, new RegExp(`^${anchor}(?:§|$)`, "m"));
          }
          assert.equal(await readFile(join(directory, path), "utf8"), `${expected}\n`);
        });
      }

      await t.test(`edit retains the registered recovery radius ${shiftRadius}`, async () => {
        const tool = tools.get("edit");
        assert.ok(tool);
        const path = `${hashLen}-recovery.txt`;
        const text = "changed\ntarget\n";
        await writeFile(join(directory, path), text);
        await expectToolFailure(
          callTool(tool, {
            path,
            steps: [{ action: "delete", anchor: `1#${computeLineHash(1, "target", hashLen)}` }],
          }),
          "ANCHOR_MISMATCH",
          (report) => {
            const failure = report.failures?.[0];
            assert.equal(failure?.result, shiftRadius === 0 ? "unresolved" : "shifted");
            if (failure.result === "shifted") assert.match(failure.candidate, /^2#/);
          },
        );
        assert.equal(await readFile(join(directory, path), "utf8"), text);
      });

      await t.test(
        `read retains registered limit ${read.defaultLimit} and budget ${read.maxKiB} KiB`,
        async () => {
          const tool = tools.get("read");
          assert.ok(tool);
          const path = `${hashLen}-read-settings.txt`;
          const lines = ["first", "second", "third"];
          await writeFile(join(directory, path), `${lines.join("\n")}\n`);
          const result = await callTool(tool, { path, anchors: true });
          assert.equal(result.content[0].type, "text");
          assert.deepEqual(
            result.content[0].text.split("\n").filter((line: string) => /^\d+#/.test(line)),
            lines
              .slice(0, read.defaultLimit)
              .map(
                (content, index) =>
                  `${index + 1}#${computeLineHash(index + 1, content, hashLen)}${ROW_SEPARATOR}${content}`,
              ),
          );
          assert.equal(reportOf(result, "read")?.nextOffset, read.defaultLimit + 1);

          const wide = "界".repeat(500);
          await writeFile(join(directory, path), `${wide}\n`);
          const bounded = await callTool(tool, { path, anchors: true });
          assert.equal(bounded.content[0].type, "text");
          if (read.maxKiB === 1) {
            const maxBytes = read.maxKiB * 1024;
            assert.equal(reportOf(bounded, "read")?.lineTooLong, formatByteSize(maxBytes));
            assert.doesNotMatch(bounded.content[0].text, /^\d+#/m);
          } else {
            assert.ok(
              bounded.content[0].text.includes(
                `1#${computeLineHash(1, wide, hashLen)}${ROW_SEPARATOR}${wide}`,
              ),
            );
            assert.equal(reportOf(bounded, "read")?.outputLimit, undefined);
            assert.equal(reportOf(bounded, "read")?.nextOffset, undefined);
          }
        },
      );

      await t.test(
        `grep retains registered limit ${grep.defaultLimit} and context ${grep.defaultContext}`,
        async () => {
          const tool = tools.get("grep");
          assert.ok(tool);
          const path = `${hashLen}-grep-settings.txt`;
          const lines = [
            "before one",
            "needle one",
            "after one",
            "gap",
            "before two",
            "needle two",
            "after two",
            "gap",
            "before three",
            "needle three",
            "after three",
          ];
          await writeFile(join(directory, path), `${lines.join("\n")}\n`);
          const result = await callTool(tool, {
            path,
            pattern: "needle",
            literal: true,
            anchors: true,
          });
          assert.equal(result.content[0].type, "text");
          assert.deepEqual(
            result.content[0].text.split("\n").filter((line: string) => /^\d+#/.test(line)),
            expectedGrepLines.map((line) => {
              const content = lines[line - 1];
              const separator = content.startsWith("needle") ? ROW_SEPARATOR : CONTEXT_SEPARATOR;
              return `${line}#${computeLineHash(line, content, hashLen)}${separator}${content}`;
            }),
          );
          assert.equal(reportOf(result, "grep")?.matchLimit, grep.defaultLimit);
        },
      );

      await t.test(
        `replace retains registered regex timeout ${replace.regexTimeoutMs}ms`,
        async () => {
          const tool = tools.get("replace");
          assert.ok(tool);
          const path = `${hashLen}-replace-settings.txt`;
          const original = `${"a".repeat(35)}!`;
          await writeFile(join(directory, path), original);
          await expectToolFailure(
            callTool(tool, {
              path,
              replacements: [{ find: "^(a+)+$", replace: "changed", literal: false }],
            }),
            "REGEX_TIMEOUT",
            (report) => {
              assert.equal(report.timeoutMs, replace.regexTimeoutMs);
              assert.equal(report.publication, "NOT_PUBLISHED");
            },
          );
          assert.equal(await readFile(join(directory, path), "utf8"), original);
        },
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
