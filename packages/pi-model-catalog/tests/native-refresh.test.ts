import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  RpcClient,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { deferred } from "./deferred.ts";
import { waitForState } from "./wait-for-state.ts";

let directory: string;
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pi-native-refresh-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  previousOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = directory;
  process.env.PI_OFFLINE = "1";
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = previousOffline;
  await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  let status = 200;
  let requests = 0;
  const authorizations: Array<string | undefined> = [];
  let payload = [
    {
      id: "cached",
      name: "Cached model",
      contextWindow: 600000,
      maxTokens: 32000,
    },
  ];
  let hold: (() => Promise<void>) | undefined;
  const server = createServer((request, response) => {
    assert.equal(request.url, "/catalog");
    authorizations.push(request.headers.authorization);
    requests++;
    const send = () => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    if (hold) void hold().then(send);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const models = {
    providers: {
      origin: {
        api: "openai-responses",
        apiKey: "local-origin-key",
        baseUrl: url,
        models: [
          {
            id: "baseline",
            name: "Baseline",
            contextWindow: 128000,
            maxTokens: 4096,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
      target: {
        api: "openai-responses",
        apiKey: "local-target-key",
        baseUrl: `${url}/v1`,
      },
    },
  };
  const modelsBytes = Buffer.from(
    `\uFEFF// retained configuration\r\n${JSON.stringify(models, null, 2).replaceAll("\n", "\r\n")}\r\n`,
  );
  await writeFile(join(directory, "models.json"), modelsBytes);
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { target: { catalogUrl: `${url}/catalog` } } }),
  );
  await writeFile(
    join(directory, "settings.json"),
    JSON.stringify({
      packages: [],
      extensions: [],
      defaultProvider: "origin",
      defaultModel: "baseline",
    }),
  );
  return {
    models,
    modelsBytes,
    requests: () => requests,
    authorizations,
    holdResponse: () => {
      const requested = deferred();
      const released = deferred();
      hold = () => {
        requested.resolve();
        return released.promise;
      };
      return { requested: requested.promise, release: released.resolve };
    },
    replaceModels: (models: typeof payload) => {
      payload = models;
    },
    fail: () => {
      status = 503;
    },
  };
}
async function loadSession() {
  const runtime = await ModelRuntime.create({
    modelsPath: join(directory, "models.json"),
    authPath: join(directory, "auth.json"),
    modelsStorePath: join(directory, "models-store.json"),
    allowModelNetwork: false,
  });
  const registry = new ModelRegistry(runtime);
  const settingsManager = SettingsManager.inMemory({
    packages: [],
    extensions: [],
    defaultProvider: "origin",
    defaultModel: "baseline",
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    additionalExtensionPaths: [join(import.meta.dirname, "../src/index.ts")],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    modelRuntime: runtime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(directory),
    noTools: "all",
  });
  cleanups.push(async () => session.dispose());
  const errors: string[] = [];
  await session.bindExtensions({
    onError: (error) => errors.push(error.error),
  });
  assert.equal(errors.length, 0, errors.join("\n"));
  return { session, registry };
}
function readPublishedCache(modelId: string) {
  const cache = readFileSync(join(directory, "models-store.json"));
  assert.ok(
    cache.includes(JSON.stringify(modelId)),
    `models-store.json does not contain target/${modelId}`,
  );
  return cache;
}

function waitForPublishedCatalog(
  registry: ModelRegistry,
  modelId: string,
  removedId?: string,
) {
  return waitForState(() => {
    assert.ok(
      registry.find("target", modelId),
      `target/${modelId} was not published in the host registry`,
    );
    if (removedId) {
      assert.equal(
        registry.find("target", removedId),
        undefined,
        `target/${removedId} was not removed from the host registry`,
      );
    }
    return readPublishedCache(modelId);
  });
}

function rpcTrace(t: TestContext) {
  const started = performance.now();
  return (stage: string) =>
    t.diagnostic(`${(performance.now() - started).toFixed(0)} ms ${stage}`);
}

async function rpc(online: boolean, trace: ReturnType<typeof rpcTrace>) {
  const mode = online ? "online" : "offline";
  const packagePath = findPackageJSON(
    "@earendil-works/pi-coding-agent",
    import.meta.url,
  );
  assert.ok(packagePath, "Pi package.json could not be resolved");
  const manifest: unknown = JSON.parse(await readFile(packagePath, "utf8"));
  assert.ok(
    manifest &&
      typeof manifest === "object" &&
      "bin" in manifest &&
      manifest.bin &&
      typeof manifest.bin === "object" &&
      "pi" in manifest.bin &&
      typeof manifest.bin.pi === "string" &&
      manifest.bin.pi.length > 0,
    "Pi package.json must declare bin.pi",
  );
  const preload = join(directory, "local-network-only.mjs");
  await writeFile(
    preload,
    `
import http from "node:http";
import https from "node:https";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
if (process.env.CATALOG_TEST_ONLINE === "1") delete process.env.PI_OFFLINE;
else process.env.PI_OFFLINE = "1";
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete process.env[name];
process.env.NO_PROXY = "*";
const diagnostics = join(process.env.PI_CODING_AGENT_DIR, "rpc-network.jsonl");
appendFileSync(diagnostics, JSON.stringify({ online: process.env.CATALOG_TEST_ONLINE, offline: process.env.PI_OFFLINE ?? null }) + "\\n");
for (const name of Object.keys(process.env)) {
  if (/(API_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET)$/.test(name)) delete process.env[name];
}
function local(input) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") throw new Error("Test denied nonlocal network request");
}
let fetchLocal = globalThis.fetch;
const guardedFetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  appendFileSync(diagnostics, JSON.stringify({ host: url.hostname, path: url.pathname }) + "\\n");
  local(input);
  return fetchLocal(input, init).catch((error) => {
    appendFileSync(diagnostics, JSON.stringify({ error: error.message, cause: error.cause?.code }) + "\\n");
    throw error;
  });
};
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  get: () => guardedFetch,
  set: (implementation) => { fetchLocal = implementation; },
});
for (const transport of [http, https]) {
  for (const method of ["request", "get"]) {
    const original = transport[method];
    transport[method] = function(input, ...args) {
      if (typeof input === "string" || input instanceof URL) local(input);
      else if (!["127.0.0.1", "localhost", "::1"].includes(input.hostname ?? input.host)) throw new Error("Test denied nonlocal network request");
      return original.call(this, input, ...args);
    };
  }
}
syncBuiltinESMExports();
`,
  );
  const client = new RpcClient({
    cliPath: resolve(dirname(packagePath), manifest.bin.pi),
    cwd: directory,
    env: {
      PI_CODING_AGENT_DIR: directory,
      PI_TELEMETRY: "0",
      PI_SKIP_VERSION_CHECK: "1",
      CATALOG_TEST_ONLINE: online ? "1" : "0",
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    },
    provider: "origin",
    model: "baseline",
    args: [
      ...(online ? [] : ["--offline"]),
      "--no-session",
      "--no-extensions",
      "--extension",
      join(import.meta.dirname, "../src/index.ts"),
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-tools",
    ],
  });
  cleanups.push(async () => {
    trace(`stop ${mode} Pi RPC during cleanup`);
    await client.stop();
    trace(`${mode} Pi RPC cleanup complete`);
  });
  const started = performance.now();
  await client.start();
  trace(
    `${mode} Pi RPC client started after ${(performance.now() - started).toFixed(0)} ms`,
  );
  return client;
}
async function waitForCachedModel(
  t: TestContext,
  client: Pick<RpcClient, "getAvailableModels" | "getStderr">,
  requests: () => number,
) {
  const report = () => {
    let network: string;
    try {
      network = readFileSync(join(directory, "rpc-network.jsonl"), "utf8");
    } catch (error) {
      network = String(error);
    }
    t.diagnostic(
      `Waiting for RPC to expose target/cached. Catalog requests=${requests()}. Network diagnostics: ${network}. Stderr: ${client.getStderr()}`,
    );
  };
  t.signal.addEventListener("abort", report, { once: true });
  try {
    return await waitForState(
      async () => {
        t.signal.throwIfAborted();
        const model = (await client.getAvailableModels()).find(
          (model) => model.provider === "target" && model.id === "cached",
        );
        assert.ok(model, "RPC has not published target/cached");
        return model;
      },
      {
        timeoutMs: 5000,
        description: "Waiting for RPC to expose target/cached",
      },
    );
  } catch (error) {
    if (!t.signal.aborted) report();
    throw error;
  } finally {
    t.signal.removeEventListener("abort", report);
  }
}

test("RPC model polling times out when a model query never answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const modelQuery = t.mock.fn(() => new Promise<never>(() => {}));
  const failure = assert.rejects(
    waitForCachedModel(
      t,
      { getAvailableModels: modelQuery, getStderr: () => "" },
      () => 0,
    ),
    /Waiting for RPC to expose target\/cached timed out after 5000 ms/,
  );
  t.mock.timers.tick(5000);
  const rejected = await Promise.race([
    failure.then(() => true),
    setImmediate(false),
  ]);
  assert.equal(
    rejected,
    true,
    "RPC polling is still pending after its deadline",
  );
  assert.equal(modelQuery.mock.callCount(), 1);
});

test("native host refresh persists catalog, failed refresh keeps cache and models, offline restart restores it", async () => {
  const state = await fixture();
  const first = await loadSession();
  assert.equal(state.requests(), 0);
  const result = await first.registry.refresh({
    providers: ["target"],
    allowNetwork: true,
    force: true,
  });
  assert.equal(result.errors.size, 0);
  const cacheBefore = await waitForPublishedCatalog(first.registry, "cached");
  assert.equal(state.requests(), 1);
  const model = first.registry.find("target", "cached");
  assert.ok(model);
  assert.equal(model.contextWindow, 600000);
  state.fail();
  const failed = await first.registry.refresh({
    providers: ["target"],
    allowNetwork: true,
    force: true,
  });
  assert.ok(failed.errors.has("target"));
  const retained = first.registry.find("target", "cached");
  assert.equal(retained?.headers, undefined);
  assert.deepEqual({ ...retained, headers: undefined }, model);
  assert.deepEqual(
    await readFile(join(directory, "models-store.json")),
    cacheBefore,
  );
  assert.deepEqual(
    await readFile(join(directory, "models.json")),
    state.modelsBytes,
  );
  first.session.dispose();
  const second = await loadSession();
  await waitForState(() =>
    assert.equal(
      second.registry.find("target", "cached")?.contextWindow,
      600000,
      "offline restart did not restore target/cached with its context window",
    ),
  );
  assert.equal(state.requests(), 2);
  assert.deepEqual(
    await readFile(join(directory, "models.json")),
    state.modelsBytes,
  );
});
test("offline cache uses the current models.json routing", async () => {
  const state = await fixture();
  const first = await loadSession();
  const result = await first.registry.refresh({
    providers: ["target"],
    allowNetwork: true,
  });
  assert.equal(result.errors.size, 0);
  await waitForPublishedCatalog(first.registry, "cached");
  first.session.dispose();

  const { providers } = state.models;
  const baseUrl = `${providers.target.baseUrl}/changed`;
  const api = "anthropic-messages";
  const content = JSON.stringify({
    providers: { ...providers, target: { ...providers.target, api, baseUrl } },
  });
  await writeFile(join(directory, "models.json"), content);
  const second = await loadSession();
  await waitForState(() => {
    const model = second.registry.find("target", "cached");
    assert.equal(model?.api, api);
    assert.equal(model.baseUrl, baseUrl);
  });
  assert.equal(state.requests(), 1);
  assert.equal(await readFile(join(directory, "models.json"), "utf8"), content);
});

test(
  "real online Pi RPC automatically fetches and selects catalog with no command and restores it offline across process restart",
  { timeout: 30000 },
  async (t) => {
    const trace = rpcTrace(t);
    trace("create HTTP fixture");
    const state = await fixture();
    const response = state.holdResponse();
    trace("start online Pi RPC with the catalog response held");
    const first = await rpc(true, trace);
    try {
      const [, models] = await waitForState(
        () => Promise.all([response.requested, first.getAvailableModels()]),
        {
          timeoutMs: 5000,
          description:
            "Waiting for RPC model query before releasing the catalog response",
        },
      );
      assert.ok(
        models.some(
          (model) => model.provider === "origin" && model.id === "baseline",
        ),
      );
      assert.ok(
        !models.some(
          (model) => model.provider === "target" && model.id === "cached",
        ),
      );
    } finally {
      response.release();
    }
    const commands = await first.getCommands();
    assert.equal(
      commands.some((command) => command.name === "model-catalog"),
      false,
    );
    trace("wait for online RPC to expose target/cached");
    const model = await waitForCachedModel(t, first, state.requests);
    assert.equal(model.contextWindow, 600000);
    assert.equal(state.requests(), 1);
    trace("select target/cached in online RPC");
    await first.setModel("target", "cached");
    trace("read selected online model");
    assert.equal((await first.getState()).model?.id, "cached");
    trace("read online RPC messages");
    assert.deepEqual(await first.getMessages(), []);
    trace("check online models.json");
    assert.deepEqual(
      await readFile(join(directory, "models.json")),
      state.modelsBytes,
    );
    trace("wait for online RPC to persist target/cached");
    await waitForState(() => readPublishedCache("cached"));
    trace("stop online Pi RPC");
    await first.stop();
    trace("start offline Pi RPC");
    const second = await rpc(false, trace);
    trace("wait for offline RPC to expose target/cached");
    assert.equal(
      (await waitForCachedModel(t, second, state.requests)).contextWindow,
      600000,
    );
    trace("select target/cached in offline RPC");
    await second.setModel("target", "cached");
    trace("read selected offline model");
    assert.equal((await second.getState()).model?.id, "cached");
    assert.equal(state.requests(), 1);
    trace("check offline models.json");
    assert.deepEqual(
      await readFile(join(directory, "models.json")),
      state.modelsBytes,
    );
    trace("assertions complete");
  },
);
test(
  "real offline Pi RPC restores host cache produced through its public refresh API",
  { timeout: 15000 },
  async (t) => {
    const trace = rpcTrace(t);
    trace("create HTTP fixture");
    const state = await fixture();
    trace("start in-process Pi session");
    const { registry, session } = await loadSession();
    trace("refresh target through the public host registry");
    assert.equal(
      (await registry.refresh({ providers: ["target"], allowNetwork: true }))
        .errors.size,
      0,
    );
    trace("wait for host registry and disk cache to publish target/cached");
    await waitForPublishedCatalog(registry, "cached");
    trace("dispose in-process Pi session");
    session.dispose();
    trace("start offline Pi RPC");
    const client = await rpc(false, trace);
    trace("wait for offline RPC to expose target/cached");
    assert.equal(
      (await waitForCachedModel(t, client, state.requests)).contextWindow,
      600000,
    );
    assert.equal(state.requests(), 1);
    trace("check offline models.json");
    assert.deepEqual(
      await readFile(join(directory, "models.json")),
      state.modelsBytes,
    );
    trace("assertions complete");
  },
);

test("native host catalog refresh never forwards inference credentials to catalogUrl", async () => {
  const state = await fixture();
  const { registry } = await loadSession();
  const result = await registry.refresh({
    providers: ["target"],
    allowNetwork: true,
    force: true,
  });
  assert.equal(result.errors.size, 0);
  assert.equal(state.requests(), 1);
  assert.deepEqual(state.authorizations, [undefined]);
});

test("inheritance replaces an old target catalog cache without persisting a target copy", async () => {
  const state = await fixture();
  const first = await loadSession();
  assert.equal(
    (
      await first.registry.refresh({
        providers: ["target"],
        allowNetwork: true,
      })
    ).errors.size,
    0,
  );
  assert.ok(first.registry.find("target", "cached"));
  first.session.dispose();
  const cacheBefore = await readFile(join(directory, "models-store.json"));
  await writeFile(
    join(directory, "extensions", "pi-model-catalog", "config.json"),
    JSON.stringify({ providers: { target: { inherit: "origin" } } }),
  );
  const second = await loadSession();
  assert.equal(
    second.registry.find("target", "baseline")?.contextWindow,
    128000,
  );
  assert.equal(second.registry.find("target", "cached"), undefined);
  for (const allowNetwork of [false, true]) {
    assert.equal(
      (await second.registry.refresh({ providers: ["target"], allowNetwork }))
        .errors.size,
      0,
    );
  }
  assert.deepEqual(
    await readFile(join(directory, "models-store.json")),
    cacheBefore,
  );
  assert.deepEqual(
    await readFile(join(directory, "models.json")),
    state.modelsBytes,
  );
  assert.equal(state.requests(), 1);
});

test("remote models removed after extension reload disappear from host catalog and offline cache", async () => {
  const state = await fixture();
  const first = await loadSession();
  assert.equal(
    (
      await first.registry.refresh({
        providers: ["target"],
        allowNetwork: true,
      })
    ).errors.size,
    0,
  );
  await waitForPublishedCatalog(first.registry, "cached");
  await first.session.reload();
  state.replaceModels([
    {
      id: "replacement",
      name: "Replacement",
      contextWindow: 256000,
      maxTokens: 8192,
    },
  ]);
  const refreshed = await first.registry.refresh({
    providers: ["target"],
    allowNetwork: true,
  });
  assert.equal(refreshed.errors.size, 0);
  await waitForPublishedCatalog(first.registry, "replacement", "cached");
  assert.equal(
    first.registry.find("target", "replacement")?.contextWindow,
    256000,
  );
  first.session.dispose();
  const second = await loadSession();
  await waitForState(() => {
    assert.equal(
      second.registry.find("target", "replacement")?.contextWindow,
      256000,
      "offline restart did not restore target/replacement with its context window",
    );
    assert.equal(
      second.registry.find("target", "cached"),
      undefined,
      "offline restart restored the removed target/cached model",
    );
  });
  assert.equal(state.requests(), 2);
  assert.deepEqual(
    await readFile(join(directory, "models.json")),
    state.modelsBytes,
  );
});
