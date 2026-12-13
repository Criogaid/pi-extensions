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
          "--no-session",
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
        assert.equal(g.posts.length, 1);
        assert.equal(g.posts[0].body.input.at(-1).type, "compaction_trigger");
        await send({ type: "prompt", message: "continue" }, "agent_end");
        assert.equal(g.frames[3].previous_response_id, undefined);
        assert.equal(
          g.frames[3].input.filter((i) => i.encrypted_content === "opaque")
            .length,
          1,
        );
        await send({ type: "set_thinking_level", level: "xhigh" }, "response");
        await send({ type: "prompt", message: "continue again" }, "agent_end");
        assert.equal(g.frames[4].previous_response_id, "resp_4");
        assert.equal(g.frames[4].reasoning.effort, "high");
        assert.equal(g.frames[4].input.at(-1).reasoning.effort, "xhigh");
      }
      const count = g.frames.length;
      g.toolFrame = count + 1;
      await send({ type: "prompt", message: "use lookup" }, "agent_end");
      assert.equal(g.frames.length, count + 2);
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
    },
  );
}
