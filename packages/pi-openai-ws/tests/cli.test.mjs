import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gateway } from "./server.mjs";

const compaction = resolve("../pi-codex-compaction");
for (const withCompaction of [false, true]) {
  test(
    `Pi preserves the effort baseline and continues over WS ${withCompaction ? "with compaction" : "alone"}`,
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
        `export default function(pi){
        pi.registerTool({name:"lookup",label:"lookup",description:"Look up a test value",parameters:{type:"object",properties:{id:{type:"integer"}}},async execute(){return {content:[{type:"text",text:"lookup result"}],details:{}}}})
        pi.on("session_start",()=>pi.setActiveTools(["lookup"]))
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
            modelOverrides: { "gpt-6.3-astra": { contextWindow: 400000 } },
          },
        },
      });
      const child = spawn(
        process.execPath,
        [
          resolve(
            "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
          ),
          "--mode",
          "rpc",
          "--session-dir",
          mkdtempSync(join(tmpdir(), "openai-ws-sessions-")),
          "--tools",
          "lookup",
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
      assert.equal(g.frames[1].reasoning.effort, "low");
      assert.deepEqual(
        g.frames[1].input.map((i) => i.type ?? i.role),
        ["user", "configuration_update"],
      );
      assert.equal(g.frames[1].input[1].reasoning.effort, "high");
      assert.equal(g.frames[2].previous_response_id, "resp_2");
      assert.equal(g.frames[2].input.length, 1);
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
        await send({ type: "prompt", message: "/persistent" }, "response");
        await send(
          { type: "prompt", message: "continue in persistent mode" },
          "agent_end",
        );
        const latest = g.frames.at(-1);
        assert.equal(latest.input.at(-1).reasoning.effort, "disabled");
        const before = g.frames.length;
        g.expire = true;
        await send({ type: "compact" }, "response");
        assert.equal(g.frames.length, before + 2);
        const [delta, full] = g.frames.slice(before);
        assert.deepEqual(delta.input, [{ type: "compaction_trigger" }]);
        assert.equal(delta.previous_response_id, "resp_" + before);
        assert.equal(full.previous_response_id, undefined);
        assert.equal(full.reasoning.effort, latest.reasoning.effort);
        assert.ok(
          full.input.some(
            (i) =>
              i.type === "configuration_update" &&
              i.reasoning.effort === "disabled",
          ),
        );
        assert.equal(full.input.at(-1).type, "compaction_trigger");
        assert.equal(g.posts.length, 0);
      }
    },
  );
}
