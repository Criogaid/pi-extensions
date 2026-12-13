import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gateway } from "./server.mjs";

test("Pi loads the local package and reuses a connection across two prompts", async (t) => {
  const g = await gateway(t);
  const dir = mkdtempSync(join(tmpdir(), "openai-ws-"));
  const put = (file, obj) =>
    writeFileSync(join(dir, file + ".json"), JSON.stringify(obj));
  put("settings", {
    packages: [resolve(".")],
    transport: "websocket-cached",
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
      "--no-tools",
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
      if (event.type === "response" && !event.success) assert.fail(event.error);
      if (event.type === type) return event;
    }
  }
  for (const message of ["hello", "next"]) {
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
  assert.equal(g.frames[1].input.length, 1);
  const commands = await send({ type: "get_commands" }, "response");
  assert.ok(commands.data.commands.some((c) => c.name === "ws"));
});
