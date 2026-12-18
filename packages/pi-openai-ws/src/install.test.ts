import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { normalizeContext } from "@earendil-works/pi-ai";
import { gateway } from "./server.testing.ts";

test("the Pi loader runs an isolated installation with only production dependencies", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ws-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const path of ["package.json", "src"])
    cpSync(path, join(dir, path), {
      recursive: true,
      filter: (source) => !/\.(test|testing)\.ts$/.test(basename(source)),
    });
  const npmPath = process.env.npm_execpath;
  assert.ok(npmPath);
  execFileSync(
    process.execPath,
    [npmPath, "install", "--omit=dev", "--omit=peer", "--no-audit", "--no-fund"],
    { cwd: dir, timeout: 90000 },
  );
  for (const name of ["@earendil-works/pi-ai", "openai", "typescript", "esbuild"])
    assert.equal(existsSync(join(dir, "node_modules", name)), false, name);
  const loaded = await discoverAndLoadExtensions([dir], dir, dir);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.ok(loaded.extensions[0].commands.has("ws"));
  const provider = loaded.runtime.pendingProviderRegistrations.find((p) => p.name === "openai");
  assert.ok(provider?.config.streamSimple);
  const g = await gateway(t);
  const result = await provider.config
    .streamSimple(
      {
        provider: "openai",
        api: "openai-responses",
        baseUrl: g.url,
        id: "mock",
        name: "mock",
        reasoning: false,
        input: ["text"],
        contextWindow: 400000,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      normalizeContext({
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      }),
      {
        transport: "websocket",
        apiKey: "sk-local-test",
        signal: AbortSignal.timeout(8000),
      },
    )
    .result();
  assert.equal(result.responseId, "resp_1", result.errorMessage ?? "");
  assert.equal(g.frames.length, 1);
  assert.equal(g.posts.length, 0);
});
