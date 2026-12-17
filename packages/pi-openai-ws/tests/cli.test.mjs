import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { events, gateway } from "./server.mjs";

// Exercise the public Responses protocol, including server-side clock output
// that the sibling restores when Pi sends the lookup result.
function persistentLookup(g) {
  const timing = [
    {
      type: "reasoning_deadline",
      id: "rd_1",
      deadline: "2030-01-02T00:00:00Z",
      reason: "activated",
    },
    { type: "clock_call", id: "cc_1", call_id: "call_clock" },
    {
      type: "clock_call_output",
      id: "cco_1",
      call_id: "call_clock",
      output: "2030-01-01T00:00:00Z",
    },
  ];
  g.onFrame = (socket) => {
    g.onFrame = undefined;
    const response = events(g.frames.length, true).at(-1).response;
    const call = {
      ...response.output[0],
      id: "fc_persistent",
      call_id: "call_persistent",
    };
    const output = [...timing, call];
    const send = (event) => socket.send(JSON.stringify(event));
    output.forEach((item, output_index) =>
      send({ type: "response.output_item.done", output_index, item }),
    );
    send({ type: "response.completed", response: { ...response, output } });
    return true;
  };
  return timing;
}

function inputKinds(input) {
  return input.map((item) => item.type ?? item.role);
}

async function checkCodexPersistent(g, send, toolsAt) {
  const start = g.frames.length;
  await send({ type: "prompt", message: "/persistent" }, "response");
  g.toolFrame = start + 1;
  g.toolInputTokens = undefined; // This lookup should not trigger another compaction.
  await send(
    { type: "prompt", message: "use lookup in persistent mode" },
    "agent_end",
  );
  assert.equal(g.frames.length, start + 2);
  const active = ["curr_time", "lookup", "sleep"];
  assert.deepEqual(toolsAt("before_agent_start"), active);
  assert.deepEqual(toolsAt("agent_end"), active);

  await send(
    { type: "prompt", message: "stay in persistent mode" },
    "agent_end",
  );
  assert.equal(g.frames.length, start + 3);
  assert.deepEqual(toolsAt("before_agent_start"), active);
  assert.deepEqual(toolsAt("agent_end"), active);
  await send({ type: "prompt", message: "/persistent" }, "response");
  await send({ type: "prompt", message: "normal mode" }, "agent_end");
  assert.deepEqual(toolsAt("before_agent_start"), ["lookup"]);
  assert.deepEqual(toolsAt("agent_end"), ["lookup"]);
  assert.equal(g.frames.length, start + 4);
  assert.equal(g.requests.length, 1);
  assert.equal(g.posts.length, 0);

  const frames = g.frames.slice(start);
  for (const [index, frame] of frames.entries()) {
    assert.equal(frame.previous_response_id, "resp_" + (start + index));
    assert.deepEqual(frame.reasoning, g.frames[start - 1].reasoning);
    assert.ok(!frame.tools?.some((tool) => tool.type === "clock"));
  }
  // Developer instructions and time reminders can vary between samples.
  const [enabled, result, next, disabled] = frames.map((frame) =>
    frame.input.filter(
      (item) => item.type !== undefined || item.role !== "developer",
    ),
  );
  assert.deepEqual(inputKinds(enabled), [
    "user",
    "additional_tools",
    "configuration_update",
  ]);
  assert.equal(enabled[1].tools.length, 1);
  const [clock] = enabled[1].tools;
  assert.equal(clock.type, "namespace");
  assert.equal(clock.name, "clock");
  assert.deepEqual(clock.tools.map((tool) => tool.name).sort(), [
    "curr_time",
    "sleep",
  ]);
  assert.equal(enabled.at(-1).reasoning.effort, "disabled");
  assert.deepEqual(result, [
    {
      type: "function_call_output",
      call_id: "call_1",
      output: "lookup result",
    },
  ]);
  assert.deepEqual(inputKinds(next), ["user"]);
  assert.deepEqual(inputKinds(disabled), ["user", "configuration_update"]);
  assert.equal(disabled.at(-1).reasoning.effort, "xhigh");
}

const compaction = resolve("../pi-codex-compaction");
for (const [mode, updates] of [
  ["native", "native effort updates"],
  ["codex", "compaction effort updates (default Codex Persistent)"],
  ["responses", "compaction effort updates (Responses Persistent override)"],
]) {
  const withCompaction = mode !== "native";
  test(
    `Pi continues over WS with ${updates}`,
    {
      skip:
        withCompaction &&
        !existsSync(join(compaction, "package.json")) &&
        "requires sibling pi-codex-compaction",
    },
    async (t) => {
      const g = await gateway(t);
      g.metadata = "one-turn";
      const dir = mkdtempSync(join(tmpdir(), "openai-ws-"));
      const put = (file, obj) =>
        writeFileSync(join(dir, file + ".json"), JSON.stringify(obj));
      if (withCompaction) {
        mkdirSync(join(dir, "extensions/pi-codex-compaction"), {
          recursive: true,
        });
        put("extensions/pi-codex-compaction/config", {
          version: 2,
          remoteCompaction: { enabled: true },
          reasoningEffortUpdates: { enabled: true },
        });
      }
      mkdirSync(join(dir, "extensions"), { recursive: true });
      writeFileSync(
        join(dir, "extensions", "lookup.ts"),
        `import { writeFileSync } from "node:fs";
        export default function(pi){
        pi.registerTool({name:"lookup",label:"lookup",description:"Look up a test value",parameters:{type:"object",properties:{id:{type:"integer"}}},async execute(){return {content:[{type:"text",text:"lookup result"}],details:{}}}})
        pi.on("session_start",()=>pi.setActiveTools(["lookup"]))
        // Leave dynamic tools available so the persistent command can activate its clocks.
        for(const hook of ["before_agent_start","agent_end"]) {
          pi.on(hook,()=>writeFileSync(hook+".json",JSON.stringify(pi.getActiveTools())))
        }
      }`,
      );
      put("settings", {
        packages: withCompaction ? [compaction, resolve(".")] : [resolve(".")],
        transport: "websocket-cached",
        compaction: { keepRecentTokens: 1 },
        defaultProvider: "openai",
        defaultModel: "gpt-6.3-astra",
      });
      put("models", {
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: g.url,
            apiKey: "sk-local-test",
            modelOverrides: {
              "gpt-6.3-astra": {
                contextWindow: 400000,
                compat:
                  mode === "responses"
                    ? { persistentReasoning: { protocol: "responses" } }
                    : undefined,
              },
            },
          },
        },
      });
      const child = spawn(
        process.execPath,
        [
          resolve(
            "../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
          ),
          "--mode",
          "rpc",
          "--session-dir",
          mkdtempSync(join(tmpdir(), "openai-ws-sessions-")),
          "--no-skills",
          "--no-approve",
        ],
        {
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: dir,
            PI_SKIP_VERSION_CHECK: "1",
            OPENAI_API_KEY: "sk-local-test",
          },
          cwd: dir,
          timeout: 22000,
        },
      );
      let errors = "";
      child.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      const exited = new Promise((resolve) => child.once("close", resolve));
      t.after(async () => {
        child.kill();
        await exited;
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      });
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      async function send(cmd, type) {
        child.stdin.write(JSON.stringify(cmd) + "\n");
        for (;;) {
          const { done, value } = await lines.next();
          if (done) assert.fail(errors.slice(-1100));
          const event = JSON.parse(value);
          if (event.type === "response" && !event.success)
            assert.fail(event.error);
          if (event.type === type) return event;
        }
      }
      for (const [message, level] of [
        ["hello", "low"],
        ["next", "high"],
        ["again", "high"],
      ]) {
        await send({ type: "set_thinking_level", level }, "response");
        const result = await send({ type: "prompt", message }, "agent_end");
        const last = result.messages.at(-1);
        assert.equal(
          last.content[0]?.text,
          "测试成功",
          last.errorMessage || errors.slice(-500),
        );
        assert.equal(last.api, "openai-responses");
      }
      assert.equal(g.posts.length, 0, errors.slice(-500));
      assert.equal(g.requests.length, 1);
      assert.equal(g.requests[0].auth, "Bearer sk-local-test");
      assert.equal(g.frames[1].previous_response_id, "resp_1");
      assert.equal(g.frames[0].input.at(-1).type, "configuration_update");
      assert.equal(g.frames[0].input.at(-1).reasoning.effort, "low");
      assert.equal(
        g.frames[1].reasoning.effort,
        withCompaction ? "low" : "medium",
      );
      assert.deepEqual(inputKinds(g.frames[1].input), [
        "user",
        "configuration_update",
      ]);
      assert.equal(g.frames[1].input[1].reasoning.effort, "high");
      assert.equal(g.frames[2].previous_response_id, "resp_2");
      assert.deepEqual(
        inputKinds(g.frames[2].input),
        withCompaction ? ["user"] : ["user", "configuration_update"],
      );
      if (!withCompaction)
        assert.equal(g.frames[2].input.at(-1).reasoning.effort, "high");
      const commands = await send({ type: "get_commands" }, "response");
      assert.ok(commands.data.commands.some((c) => c.name === "ws"));
      if (withCompaction)
        assert.ok(
          commands.data.commands.some((c) => c.name === "codex-compaction"),
        );
      if (withCompaction) {
        await send({ type: "compact" }, "response");
        assert.equal(g.posts.length, 0);
        assert.equal(g.requests.length, 1);
        assert.equal(g.features, "remote_compaction_v2");
        assert.ok(g.frames[2].max_output_tokens > 0);
        assert.ok(!("max_output_tokens" in g.frames[3]));
        assert.equal(g.frames[3].previous_response_id, "resp_3");
        assert.deepEqual(g.frames[3].input, [{ type: "compaction_trigger" }]);
        await send({ type: "prompt", message: "continue" }, "agent_end");
        assert.equal(g.frames[4].previous_response_id, undefined);
        assert.equal(
          g.frames[4].input.filter((i) => i.encrypted_content === "opaque")
            .length,
          1,
        );
        await send({ type: "set_thinking_level", level: "xhigh" }, "response");
        await send({ type: "prompt", message: "continue again" }, "agent_end");
        assert.equal(g.frames[5].previous_response_id, "resp_5");
        assert.equal(g.frames[5].reasoning.effort, "high");
        assert.equal(g.frames[5].input.at(-1).reasoning.effort, "xhigh");
      }
      const count = g.frames.length;
      g.toolFrame = count + 1;
      if (withCompaction) g.toolInputTokens = 394_000;
      await send({ type: "prompt", message: "use lookup" }, "agent_end");
      assert.equal(g.frames.length, count + (withCompaction ? 3 : 2));
      if (withCompaction) {
        const trigger = g.frames[count + 1];
        assert.equal(trigger.previous_response_id, "resp_" + (count + 1));
        assert.deepEqual(
          trigger.input.map((i) => i.type),
          ["function_call_output", "compaction_trigger"],
        );
        const resumed = g.frames[count + 2];
        assert.equal(resumed.previous_response_id, undefined);
        assert.equal(
          resumed.client_metadata?.["x-codex-turn-state"],
          "one-turn",
        );
        assert.equal(
          resumed.input.filter((i) => i.encrypted_content === "opaque").length,
          1,
        );
        assert.equal(g.posts.length, 0);
      }
      assert.equal(
        g.frames[count].client_metadata?.["x-codex-turn-state"],
        undefined,
      );
      assert.equal(
        g.frames[count + 1].client_metadata?.["x-codex-turn-state"],
        "one-turn",
      );
      assert.ok(
        JSON.stringify(g.frames[count + 1].input).includes("lookup result"),
      );
      assert.equal(g.requests.length, 1);
      if (withCompaction) {
        const toolsAt = (hook) =>
          JSON.parse(readFileSync(join(dir, hook + ".json"), "utf8")).sort();
        if (mode === "codex") return checkCodexPersistent(g, send, toolsAt);

        await send({ type: "prompt", message: "/persistent" }, "response");
        const start = g.frames.length;
        const timing = persistentLookup(g);
        await send(
          { type: "prompt", message: "continue in persistent mode" },
          "agent_end",
        );
        assert.equal(g.frames.length, start + 2);
        const [latest, lookupResult] = g.frames.slice(start);
        assert.equal(latest.previous_response_id, undefined);
        const position = lookupResult.input.findIndex(
          (i) => i.id === timing[0].id,
        );
        assert.ok(position >= 0);
        assert.deepEqual(
          lookupResult.input.slice(position, position + timing.length),
          timing,
        );
        assert.deepEqual(lookupResult.input.at(-1), {
          type: "function_call_output",
          call_id: "call_persistent",
          output: "lookup result",
        });
        assert.equal(lookupResult.previous_response_id, undefined);
        assert.deepEqual(toolsAt("before_agent_start"), ["lookup"]);
        assert.deepEqual(toolsAt("agent_end"), ["lookup"]);
        const checkPersistent = (frame) => {
          assert.equal(frame.reasoning.effort, undefined);
          assert.equal(frame.reasoning.experimental.persistent.deadline, "24h");
          assert.deepEqual(
            frame.tools.filter((t) => t.type === "clock"),
            [{ type: "clock" }],
          );
          assert.ok(
            !frame.input.some(
              (i) => i.type === "configuration_update" && i.reasoning?.effort,
            ),
          );
          const tools = [
            ...frame.tools,
            ...frame.input.flatMap((i) => i.tools ?? []),
          ];
          assert.ok(
            !tools.some((tool) =>
              ["clock", "curr_time", "sleep"].includes(tool.name),
            ),
          );
        };
        checkPersistent(latest);
        checkPersistent(lookupResult);
        await send(
          { type: "prompt", message: "stay in persistent mode" },
          "agent_end",
        );
        assert.deepEqual(toolsAt("before_agent_start"), ["lookup"]);
        assert.deepEqual(toolsAt("agent_end"), ["lookup"]);
        assert.equal(g.frames.length, start + 3);
        assert.deepEqual(inputKinds(g.frames.at(-1).input), ["user"]);
        checkPersistent(g.frames.at(-1));
        assert.equal(
          g.frames.at(-1).previous_response_id,
          "resp_" + (g.frames.length - 1),
        );
        const before = g.frames.length;
        g.expire = true;
        await send({ type: "compact" }, "response");
        assert.equal(g.frames.length, before + 2);
        const [delta, full] = g.frames.slice(before);
        assert.deepEqual(delta.input, [{ type: "compaction_trigger" }]);
        assert.equal(delta.previous_response_id, "resp_" + before);
        assert.equal(full.previous_response_id, undefined);
        assert.deepEqual(full.reasoning, latest.reasoning);
        checkPersistent(full);
        assert.equal(full.input.at(-1).type, "compaction_trigger");
        assert.equal(g.posts.length, 0);
        g.expire = false;
        await send({ type: "prompt", message: "/persistent" }, "response");
        await send({ type: "prompt", message: "normal mode" }, "agent_end");
        const normal = g.frames.at(-1);
        assert.deepEqual(toolsAt("agent_end"), ["lookup"]);
        assert.ok(!normal.tools?.some((t) => t.type === "clock"));
        assert.equal(normal.reasoning.experimental?.persistent, undefined);
        assert.equal(g.posts.length, 0);
      }
    },
  );
}
