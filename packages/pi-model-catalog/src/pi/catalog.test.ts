import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { apiConfig, catalogModels, resolveCatalog } from "./catalog.ts";
import { parseConfig } from "./config.ts";
import { pluginConfigPath } from "../generated/config.ts";
import modelCatalog from "../index.ts";
import { deferred } from "../deferred.testing.ts";
import { waitForState } from "../wait-for-state.testing.ts";

let directory: string;
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pi-model-catalog-"));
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
async function server(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const instance = createServer(handler);
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        instance.close((error) => (error ? reject(error) : resolve()));
        instance.closeAllConnections();
      }),
  );
  const address = instance.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}
async function fixture(baseUrl: string) {
  const config = {
    providers: {
      origin: {
        baseUrl,
        api: "openai-responses",
        apiKey: "origin-secret",
        models: [
          {
            id: "test-model",
            name: "Original display name",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 272000,
            maxTokens: 128000,
            cost: { input: 5, output: 10, cacheRead: 1, cacheWrite: 0 },
          },
        ],
        modelOverrides: { "test-model": { contextWindow: 384000 } },
      },
      target: {
        baseUrl: `${baseUrl}/v1`,
        api: "openai-responses",
        apiKey: "target-secret",
        headers: { "x-catalog-test": "retained" },
        authHeader: true,
      },
      middle: {
        baseUrl: `${baseUrl}/middle`,
        api: "openai-responses",
        apiKey: "middle-secret",
      },
    },
  };
  await writeFile(join(directory, "models.json"), JSON.stringify(config));
  const runtime = await ModelRuntime.create({
    modelsPath: join(directory, "models.json"),
    authPath: join(directory, "auth.json"),
    modelsStorePath: join(directory, "models-store.json"),
    allowModelNetwork: false,
  });
  const registry = new ModelRegistry(runtime);
  assert.equal(registry.getError(), undefined);
  return { runtime, registry, apis: apiConfig(config), config };
}
async function loadSession(
  runtime: ModelRuntime,
  withExtension = true,
  extraExtensions: string[] = [],
  mode: ExtensionContext["mode"] = "print",
) {
  const settingsManager = SettingsManager.inMemory({
    packages: [],
    extensions: [],
    defaultProvider: "origin",
    defaultModel: "test-model",
    retry: { maxRetries: 3, baseDelayMs: 1 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    additionalExtensionPaths: [
      ...extraExtensions,
      ...(withExtension ? [join(import.meta.dirname, "../index.ts")] : []),
    ],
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
    mode,
    onError: (error) => errors.push(error.error),
  });
  return { session, errors };
}
async function captureStartup(
  ctx: Pick<ExtensionContext, "mode" | "modelRegistry" | "signal"> & {
    ui: Pick<ExtensionContext["ui"], "notify">;
  },
) {
  type Event = "session_start" | "session_shutdown";
  type Handler = (event: { type: Event }, ctx: ExtensionContext) => unknown;
  const handlers = new Map<Event, Set<Handler>>();
  const registerProvider = mock.fn<ExtensionAPI["registerProvider"]>();
  const extension = {
    on(event: Event, handler: Handler) {
      assert.ok(event === "session_start" || event === "session_shutdown");
      const listeners = handlers.get(event) ?? new Set<Handler>();
      handlers.set(event, listeners);
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    registerProvider,
  };
  // Call the startup callback directly. The fake implements only the host APIs it uses.
  await modelCatalog(extension as unknown as ExtensionAPI);
  assert.equal(handlers.get("session_start")?.size, 1);
  async function emit(type: Event) {
    // The fake context supplies the fields consumed by these handlers.
    for (const handler of handlers.get(type) ?? [])
      await handler({ type }, ctx as ExtensionContext);
  }
  return {
    start: () => emit("session_start"),
    shutdown: () => emit("session_shutdown"),
    shutdownListeners: () => handlers.get("session_shutdown")?.size ?? 0,
    registerProvider,
  };
}
const context = (allowNetwork = true) => ({
  allowNetwork,
  signal: new AbortController().signal,
});
const mapModels = (payload: unknown) =>
  catalogModels(payload, "target", "http://localhost/v1", "openai-responses", []);

test("migrates a valid catalog and prefers the migrated file on subsequent loads", async (t) => {
  const { registry } = await fixture("http://127.0.0.1:1");
  const load = () =>
    captureStartup({
      mode: "print",
      modelRegistry: registry,
      signal: new AbortController().signal,
      ui: { notify: t.mock.fn() },
    });
  const legacy = join(directory, "model-catalog.json");
  const current = pluginConfigPath(directory, "pi-model-catalog");
  const config = { providers: { target: {} } };
  await writeFile(legacy, JSON.stringify(config));
  await load();
  await assert.rejects(readFile(legacy), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await readFile(current, "utf8")), config);
  await load();
  await writeFile(legacy, JSON.stringify({ providers: {} }));
  const { start, registerProvider } = await load();
  await start();
  assert.equal(registerProvider.mock.calls[0]?.arguments[0], "target");
});

test("validates inheritance before migrating a legacy catalog", async (t) => {
  const { registry } = await fixture("http://127.0.0.1:1");
  const legacy = join(directory, "model-catalog.json");
  const current = pluginConfigPath(directory, "pi-model-catalog");
  const invalid = JSON.stringify({ providers: { a: { inherit: "a" } } });
  await writeFile(legacy, invalid);
  await assert.rejects(
    captureStartup({
      mode: "print",
      modelRegistry: registry,
      signal: new AbortController().signal,
      ui: { notify: t.mock.fn() },
    }),
    /providers\.a\.inherit/,
  );
  assert.equal(await readFile(legacy, "utf8"), invalid);
  await assert.rejects(readFile(current), { code: "ENOENT" });
});

test("rejects cycles, invalid URLs and unknown source options", () => {
  for (const value of [
    { providers: { a: { inherit: "b" }, b: { inherit: "a" } } },
    { providers: { a: { inherit: "a", catalogUrl: "https://example.test" } } },
    { providers: { a: { catalogUrl: "file:///secret" } } },
    { providers: { a: { catalogUrl: "https://user:secret@example.test" } } },
    { providers: { a: { catalogUrl: "https://user@example.test" } } },
    { providers: { a: { catalogUrl: "not a URL" } } },
    { providers: { a: { unknown: true } } },
    { providers: { a: { inherit: "" } } },
    { providers: {}, unknown: true },
  ])
    assert.throws(() => parseConfig(value));
});
test("reads provider API and endpoint while leaving host routing validation to Pi", () => {
  const { api, baseUrl } = apiConfig({
    providers: {
      a: {
        api: "openai-responses",
        baseUrl: "http://localhost/v1",
        apiKey: "secret",
      },
    },
  }).a;
  assert.deepEqual({ api, baseUrl }, { api: "openai-responses", baseUrl: "http://localhost/v1" });
  for (const value of [
    null,
    {},
    { providers: [] },
    { providers: { a: { api: 4 } } },
    { providers: { a: { baseUrl: false } } },
  ])
    assert.throws(() => apiConfig(value));
});
test("maps all payload forms, defaults unknown models and drops remote routing without mutation", () => {
  const entries = [
    {
      id: "gateway",
      type: "model",
      display_name: "Gateway Model",
      api: "anthropic-messages",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 400000,
      maxTokens: 50000,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      provider: "foreign",
      baseUrl: "https://wrong.test",
      headers: { authorization: "secret" },
    },
    { id: "image", type: "image" },
    { id: "classifier", type: "classifier" },
  ];
  const before = structuredClone(entries);
  for (const payload of [entries, { data: entries }, { models: entries }]) {
    const models = mapModels(payload);
    assert.equal(models.length, 1);
    assert.deepEqual(models[0], {
      id: "gateway",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 400000,
      maxTokens: 50000,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      type: "chat",
      name: "Gateway Model",
      api: "openai-responses",
      provider: "target",
      baseUrl: "http://localhost/v1",
      headers: undefined,
    });
  }
  assert.deepEqual(entries, before);
  const [unknown] = mapModels([{ id: "unknown" }]);
  assert.equal(unknown.name, "unknown");
  assert.equal(unknown.reasoning, false);
  assert.equal(unknown.contextWindow, 128000);
  assert.equal(unknown.maxTokens, 16384);
  assert.deepEqual(unknown.input, ["text"]);
  assert.deepEqual(unknown.cost, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
});
test("uses data when models is null and prefers models when both are arrays", () => {
  const data = [{ id: "from-data" }];
  assert.deepEqual(
    mapModels({ models: null, data }).map(({ id }) => id),
    ["from-data"],
  );
  assert.deepEqual(
    mapModels({ models: [{ id: "from-models" }], data }).map(({ id }) => id),
    ["from-models"],
  );
});
test("rejects malformed payloads and metadata", () => {
  for (const payload of [null, {}, { data: {} }, "[]"]) assert.throws(() => mapModels(payload));
  for (const entry of [
    null,
    {},
    { id: 4 },
    { id: "" },
    { id: "a", name: "" },
    { id: "a", api: 4 },
    { id: "a", type: "unsupported" },
    { id: "a", type: ["image"] },
    { id: "a", type: ["classifier"] },
    { id: "a", reasoning: "true" },
    { id: "a", input: ["audio"] },
    { id: "a", contextWindow: -1 },
    { id: "a", contextWindow: 0 },
    { id: "a", contextWindow: 1.5 },
    { id: "a", maxTokens: 0 },
    { id: "a", cost: { input: 1 } },
  ])
    assert.throws(() => mapModels([entry]));
  assert.equal(mapModels([{ id: "a", maxTokens: 1 }])[0].maxTokens, 1);
});
test("preserves advanced metadata and validates nested limits and capabilities", () => {
  const metadata = {
    inputLimits: {
      maxRequestBytes: 123456,
      images: {
        maxPerMessage: 2,
        maxPerRequest: 4,
        resize: {
          maxWidth: 1024,
          maxHeight: 768,
          maxBytes: 10000,
          jpegQuality: 85,
        },
      },
    },
    promptCache: { short: 300, long: 3600 },
    thinkingLevelMap: { off: null, high: "enabled" },
    samplingParams: { temperature: 0.4 },
    samplingParamsByThinkingLevel: { high: { temperature: 1 } },
    compat: { supportsStore: false },
    cost: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      tiers: [
        {
          inputTokensAbove: 100000,
          input: 2,
          output: 4,
          cacheRead: 0,
          cacheWrite: 0,
        },
      ],
    },
  };
  const payload = [{ id: "advanced", ...metadata }];
  const before = structuredClone(payload);
  const [model] = mapModels(payload);
  for (const key of Object.keys(metadata) as Array<keyof typeof metadata>)
    assert.deepEqual(model[key], metadata[key]);
  assert.deepEqual(payload, before);
  for (const invalid of [
    { inputLimits: { maxRequestBytes: 0 } },
    { inputLimits: { images: { resize: { jpegQuality: 101 } } } },
    { inputLimits: { images: { maxPerRequest: 1.5 } } },
    { promptCache: { short: 0 } },
    { thinkingLevelMap: { high: true } },
    { samplingParamsByThinkingLevel: { high: 4 } },
    { compat: { supportsStore: "false" } },
    {
      cost: {
        ...metadata.cost,
        tiers: [
          {
            inputTokensAbove: "large",
            input: 1,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
          },
        ],
      },
    },
  ])
    assert.throws(() => mapModels([{ id: "bad", ...invalid }]));
});
test("name precedence is explicit, display_name, known name, then ID and duplicate IDs keep the latest", async () => {
  const { registry } = await fixture("http://127.0.0.1:1");
  const known = registry.getAll();
  const models = catalogModels(
    [
      { id: "test-model" },
      { id: "display", display_name: "Display" },
      { id: "explicit", name: "Explicit", display_name: "Ignored" },
      { id: "duplicate", name: "First" },
      { id: "duplicate", name: "Last" },
    ],
    "target",
    "http://localhost",
    "openai-responses",
    known,
  );
  assert.deepEqual(
    models.map((model) => model.name),
    ["Original display name", "Display", "Explicit", "Last"],
  );
});
test("inheritance wins over catalog and discovery including chained sources and overrides", async () => {
  let requests = 0;
  const url = await server((_request, response) => {
    requests++;
    response.writeHead(500).end();
  });
  const { runtime, registry, config } = await fixture(url);
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        middle: {
          ...config.providers.middle,
          modelOverrides: { "test-model": { contextWindow: 456000 } },
        },
      },
    }),
  );
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({
      providers: {
        target: { inherit: "middle", catalogUrl: `${url}/unused` },
        middle: { inherit: "origin", catalogUrl: `${url}/unused-too` },
      },
    }),
  );
  const { errors } = await loadSession(runtime);
  assert.equal(errors.length, 0, errors.join("\n"));
  assert.equal(
    (await registry.refresh({ providers: ["target"], allowNetwork: true })).errors.size,
    0,
  );
  const model = registry.find("target", "test-model");
  assert.ok(model);
  assert.equal(requests, 0);
  assert.equal(model.provider, "target");
  assert.equal(model.baseUrl, `${url}/v1`);
  assert.equal(model.contextWindow, 456000);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.cost.input, 5);
});
test("catalog URL wins over discovery and never receives inference credentials or headers", async () => {
  const requests: string[] = [];
  const url = await server((request, response) => {
    requests.push(request.url ?? "");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers["x-catalog-test"], undefined);
    response.end(
      JSON.stringify({
        models: [
          {
            id: "remote",
            contextWindow: 500000,
            provider: "foreign",
            baseUrl: "https://wrong.test",
            headers: { authorization: "do-not-copy" },
          },
        ],
      }),
    );
  });
  const { registry, apis } = await fixture(url);
  const [model] = await resolveCatalog(
    "target",
    parseConfig({ providers: { target: { catalogUrl: `${url}/catalog` } } }),
    registry,
    apis,
    context(),
  );
  assert.deepEqual(requests, ["/catalog"]);
  assert.equal(model.contextWindow, 500000);
  assert.equal(model.baseUrl, `${url}/v1`);
  assert.equal(model.provider, "target");
  assert.equal(model.headers, undefined);
});
test("discovery respects provider authorization headers while enriching known IDs", async () => {
  const url = await server((request, response) => {
    assert.equal(request.url, "/v1/models");
    assert.equal(request.headers.authorization, "Bearer target-secret");
    assert.equal(request.headers["x-catalog-test"], "retained");
    response.end(JSON.stringify({ data: [{ id: "test-model" }, { id: "unknown" }] }));
  });
  const { registry, apis } = await fixture(url);
  const models = await resolveCatalog(
    "target",
    parseConfig({ providers: { target: {} } }),
    registry,
    apis,
    { ...context(), credential: { type: "api_key", key: "runtime-secret" } },
  );
  assert.equal(models[0].provider, "target");
  assert.equal(models[0].contextWindow, 384000);
  assert.equal(models[0].reasoning, true);
  assert.equal(models[1].contextWindow, 128000);
});
test("remote metadata wins and absent fields fall back to the same provider", async () => {
  let payload = [{ id: "test-model" }];
  const url = await server((_request, response) => response.end(JSON.stringify(payload)));
  const { registry, apis, config } = await fixture(url);
  const stored = {
    ...config.providers.origin.models[0],
    name: "Target display name",
    contextWindow: 90000,
    compat: { supportsStore: false },
  };
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        target: { ...config.providers.target, models: [stored] },
      },
    }),
  );
  await registry.refresh({ allowNetwork: false });
  const source = parseConfig({ providers: { target: { catalogUrl: url } } });
  const resolve = () => resolveCatalog("target", source, registry, apis, context());
  const [model] = await resolve();
  assert.equal(model.name, stored.name);
  assert.equal(model.contextWindow, 90000);
  assert.deepEqual(model.compat, stored.compat);
  const remote = {
    id: stored.id,
    contextWindow: 100000,
    cost: { input: 0, output: 0.25, cacheRead: 0, cacheWrite: 0 },
  };
  payload = [remote];
  const [updated] = await resolve();
  assert.equal(updated.contextWindow, remote.contextWindow);
  assert.deepEqual(updated.cost, remote.cost);
});
test("API precedence is provider, remote entry, known model and missing API rejects", () => {
  const known = mapModels([{ id: "known" }]);
  assert.equal(
    catalogModels(
      [{ id: "known", api: "anthropic-messages" }],
      "target",
      "http://localhost",
      "openai-responses",
      known,
    )[0].api,
    "openai-responses",
  );
  assert.equal(
    catalogModels(
      [{ id: "known", api: "anthropic-messages" }],
      "target",
      "http://localhost",
      undefined,
      known,
    )[0].api,
    "anthropic-messages",
  );
  assert.equal(
    catalogModels([{ id: "known" }], "target", "http://localhost", undefined, known)[0].api,
    "openai-responses",
  );
  assert.throws(() =>
    catalogModels([{ id: "unknown" }], "target", "http://localhost", undefined, []),
  );
});
test("inheritance errors never fall back to a lower-priority URL", async () => {
  let requests = 0;
  const url = await server((_request, response) => {
    requests++;
    response.end("[]");
  });
  const { registry, apis } = await fixture(url);
  await assert.rejects(
    resolveCatalog(
      "target",
      parseConfig({
        providers: { target: { inherit: "missing", catalogUrl: url } },
      }),
      registry,
      apis,
      context(),
    ),
  );
  assert.equal(requests, 0);
});
test("discovery refuses redirects and honors pre-aborted and in-flight cancellation", async () => {
  const paths: string[] = [];
  let started!: () => void;
  const received = new Promise<void>((resolve) => {
    started = resolve;
  });
  const url = await server((request, response) => {
    paths.push(request.url ?? "");
    if (request.url === "/hanging") started();
    else response.writeHead(302, { location: "/elsewhere" }).end();
  });
  const { registry, apis } = await fixture(url);
  const config = parseConfig({ providers: { target: {} } });
  await assert.rejects(resolveCatalog("target", config, registry, apis, context()));
  await assert.rejects(
    resolveCatalog("target", config, registry, apis, {
      ...context(),
      signal: AbortSignal.abort(),
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(paths, ["/v1/models"]);
  const controller = new AbortController();
  const rejected = assert.rejects(
    resolveCatalog(
      "target",
      parseConfig({ providers: { target: { catalogUrl: `${url}/hanging` } } }),
      registry,
      apis,
      { ...context(), signal: controller.signal },
    ),
    { name: "AbortError" },
  );
  await received;
  controller.abort();
  await rejected;
  assert.deepEqual(paths, ["/v1/models", "/hanging"]);
});
test("Anthropic discovery uses its protocol model-list path", async () => {
  const paths: string[] = [];
  const url = await server((request, response) => {
    paths.push(request.url ?? "");
    response.end('{"data":[{"id":"discovered"}]}');
  });
  const { registry, config } = await fixture(url);
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        target: {
          ...config.providers.target,
          baseUrl: url,
          api: "anthropic-messages",
        },
      },
    }),
  );
  await registry.refresh({ allowNetwork: false });
  const [model] = await resolveCatalog(
    "target",
    parseConfig({ providers: { target: {} } }),
    registry,
    { target: { api: "anthropic-messages" } },
    context(),
  );
  assert.deepEqual(paths, ["/v1/models"]);
  assert.equal(model.api, "anthropic-messages");
});
test("automatic inheritance uses host updates and repeated session_start does not rewrap", async () => {
  const { runtime, registry, config } = await fixture("http://127.0.0.1:1");
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { target: { inherit: "origin" } } }),
  );
  const before = await readFile(join(directory, "models.json"));
  const { session, errors } = await loadSession(runtime);
  assert.equal(errors.length, 0, errors.join("\n"));
  const initial = registry.find("target", "test-model");
  assert.equal(initial?.contextWindow, 384000);
  const installed = registry.getRegisteredProviderConfig("target");
  assert.ok(installed);
  await session.bindExtensions({
    onError: (error) => errors.push(error.error),
  });
  assert.equal(registry.getRegisteredProviderConfig("target"), installed);
  config.providers.origin.modelOverrides["test-model"].contextWindow = 777000;
  await writeFile(join(directory, "models.json"), JSON.stringify(config));
  const refresh = await registry.refresh({
    providers: ["target"],
    allowNetwork: false,
  });
  assert.equal(refresh.errors.size, 0);
  assert.equal(registry.find("target", "test-model")?.contextWindow, 777000);
  assert.notDeepEqual(await readFile(join(directory, "models.json")), before);
  assert.equal(errors.length, 0, errors.join("\n"));
});
test("reports both startup failures once and installs later catalogs in order", async (t) => {
  const { runtime, registry, config } = await fixture("http://127.0.0.1:1");
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        target: {
          ...config.providers.target,
          models: config.providers.origin.models,
        },
      },
    }),
  );
  await registry.refresh({ providers: ["target"], allowNetwork: false });
  const retained = registry.find("target", "test-model");
  assert.ok(retained);
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({
      providers: {
        target: { inherit: "missing-source" },
        "missing-target": {},
        middle: { inherit: "origin" },
        origin: {},
      },
    }),
  );
  const refreshOriginal = ModelRegistry.prototype.refresh;
  let originRegisteredAtSourceRefresh: boolean | undefined;
  const refresh = t.mock.method(
    ModelRegistry.prototype,
    "refresh",
    function (this: ModelRegistry, options: Parameters<ModelRegistry["refresh"]>[0]) {
      if (options?.providers?.length === 1 && options.providers[0] === "origin") {
        originRegisteredAtSourceRefresh ??=
          registry.getRegisteredProviderConfig("origin") !== undefined;
      }
      return refreshOriginal.call(this, options);
    },
  );
  const { session, errors } = await loadSession(runtime);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /providers\.target\.inherit\b/);
  assert.match(errors[0], /source provider does not exist/);
  assert.match(errors[0], /providers\.missing-target\b/);
  assert.match(errors[0], /configure the provider in models\.json first/);
  assert.equal(
    originRegisteredAtSourceRefresh,
    true,
    "origin must be registered when middle prepares its source snapshot",
  );
  assert.deepEqual(registry.find("target", "test-model"), retained);
  assert.equal(registry.getRegisteredProviderConfig("target"), undefined);
  assert.equal(registry.getRegisteredProviderConfig("missing-target"), undefined);
  const origin = registry.getRegisteredProviderConfig("origin");
  const middle = registry.getRegisteredProviderConfig("middle");
  assert.ok(origin && middle);
  assert.equal(registry.find("origin", "test-model")?.contextWindow, 384000);
  assert.equal(registry.find("middle", "test-model")?.contextWindow, 384000);
  const assertStartupRefreshes = () => {
    const calls = refresh.mock.calls.map(({ arguments: [options] }) => ({
      providers: options?.providers,
      allowNetwork: options?.allowNetwork,
    }));
    const sourceRefresh = { providers: ["origin"], allowNetwork: false };
    assert.deepEqual(calls.slice(0, 3), [
      { providers: ["missing-source"], allowNetwork: false },
      sourceRefresh,
      { providers: ["origin", "middle"], allowNetwork: false },
    ]);
    // Pi also reads origin offline when refreshing middle, so the call count depends on Pi's queue.
    for (const call of calls.slice(3)) assert.deepEqual(call, sourceRefresh);
  };
  assertStartupRefreshes();
  await session.bindExtensions({
    onError: (error) => errors.push(error.error),
  });
  assert.equal(errors.length, 1);
  assertStartupRefreshes();
  assert.equal(registry.getRegisteredProviderConfig("origin"), origin);
  assert.equal(registry.getRegisteredProviderConfig("middle"), middle);
});

test("throws the original cancellation during preparation and skips later providers", async (t) => {
  const { registry } = await fixture("http://127.0.0.1:1");
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({
      providers: { target: { inherit: "origin" }, middle: {} },
    }),
  );
  const controller = new AbortController();
  const reason = new Error("startup cancelled");
  const refresh = registry.refresh.bind(registry);
  const prepare = t.mock.method(
    registry,
    "refresh",
    async (options: Parameters<ModelRegistry["refresh"]>[0]) => {
      assert.deepEqual(options?.providers, ["origin"]);
      assert.equal(options?.signal, controller.signal);
      controller.abort(reason);
      return refresh(options);
    },
  );
  const { start, registerProvider } = await captureStartup({
    mode: "print",
    modelRegistry: registry,
    signal: controller.signal,
    ui: { notify: t.mock.fn() },
  });
  await assert.rejects(start, (error) => error === reason);
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(registerProvider.mock.callCount(), 0);
});

test("RPC refreshes only the healthy provider and waits for its offline refresh", async (t) => {
  const url = await server((request, response) => {
    assert.equal(request.url, "/catalog");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify([{ id: "healthy-model" }]));
  });
  const { registry } = await fixture(url);
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({
      providers: {
        target: { inherit: "missing-source" },
        origin: { catalogUrl: `${url}/catalog` },
      },
    }),
  );
  const offlineStarted = deferred();
  const releaseOffline = deferred();
  const refresh = registry.refresh.bind(registry);
  const observed = t.mock.method(
    registry,
    "refresh",
    async (options: Parameters<ModelRegistry["refresh"]>[0]) => {
      if (options?.allowNetwork === false && options.providers?.includes("origin")) {
        offlineStarted.resolve();
        await releaseOffline.promise;
      }
      // The in-process host defaults to offline mode. Background RPC calls access only the fixture's local catalog.
      return refresh({
        ...options,
        allowNetwork: options?.allowNetwork ?? true,
      });
    },
  );
  const refreshes = () =>
    observed.mock.calls.map(({ arguments: [options] }) => ({
      providers: options?.providers,
      allowNetwork: options?.allowNetwork,
    }));
  const { start, registerProvider } = await captureStartup({
    mode: "rpc",
    modelRegistry: registry,
    signal: new AbortController().signal,
    ui: { notify: t.mock.fn() },
  });
  registerProvider.mock.mockImplementation((id, config?) => {
    assert.ok(typeof id === "string" && config);
    registry.registerProvider(id, config);
  });
  const reported = assert.rejects(start(), (error: Error) => {
    assert.match(error.message, /providers\.target\.inherit\b/);
    assert.match(error.message, /source provider does not exist/);
    return true;
  });
  try {
    await waitForState(() => offlineStarted.promise, {
      description: "Waiting for the healthy provider's offline refresh",
    });
    assert.deepEqual(refreshes(), [
      { providers: ["missing-source"], allowNetwork: false },
      { providers: ["origin"], allowNetwork: false },
    ]);
  } finally {
    releaseOffline.resolve();
    await reported;
  }
  assert.deepEqual(refreshes(), [
    { providers: ["missing-source"], allowNetwork: false },
    { providers: ["origin"], allowNetwork: false },
    { providers: ["origin"], allowNetwork: undefined },
  ]);
  await waitForState(() => {
    assert.ok(
      registry.find("origin", "healthy-model"),
      "RPC refresh did not publish origin/healthy-model",
    );
  });
});

test("RPC reports a sole preparation failure without starting a refresh", async (t) => {
  const { registry } = await fixture("http://127.0.0.1:1");
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { "missing-target": {} } }),
  );
  const refresh = t.mock.method(registry, "refresh");
  const { start, registerProvider } = await captureStartup({
    mode: "rpc",
    modelRegistry: registry,
    signal: new AbortController().signal,
    ui: { notify: t.mock.fn() },
  });
  await assert.rejects(start(), (error: Error) => {
    assert.match(error.message, /providers\.missing-target\b/);
    assert.match(error.message, /configure the provider in models\.json first/);
    return true;
  });
  assert.equal(registerProvider.mock.callCount(), 0);
  assert.equal(refresh.mock.callCount(), 0);
});

for (const shutdown of [false, true]) {
  for (const rejected of [false, true]) {
    test(`RPC background refresh ${rejected ? "rejection" : "provider error"} ${shutdown ? "after shutdown" : "while live"}`, async (t) => {
      const { registry } = await fixture("http://127.0.0.1:1");
      await writeFile(
        join(directory, "model-catalog.json"),
        JSON.stringify({ providers: { target: {} } }),
      );
      const error = new Error("catalog unavailable");
      const refresh = registry.refresh.bind(registry);
      const background = Promise.withResolvers<Awaited<ReturnType<ModelRegistry["refresh"]>>>();
      const observed = t.mock.method(
        registry,
        "refresh",
        async (options: Parameters<ModelRegistry["refresh"]>[0]) => {
          if (options?.allowNetwork === false) return refresh(options);
          return background.promise;
        },
      );
      const notify = t.mock.fn<ExtensionContext["ui"]["notify"]>();
      const startup = await captureStartup({
        mode: "rpc",
        modelRegistry: registry,
        signal: new AbortController().signal,
        ui: { notify },
      });
      await startup.start();
      assert.equal(startup.shutdownListeners(), 1);
      const signal = observed.mock.calls.find(
        ({ arguments: [options] }) => options?.allowNetwork !== false,
      )?.arguments[0]?.signal;
      assert.ok(signal && !signal.aborted);
      if (shutdown) {
        await startup.shutdown();
        assert.equal(signal.aborted, true);
      }
      if (rejected) background.reject(error);
      else {
        const result = await refresh({ providers: ["target"], allowNetwork: false });
        background.resolve({ ...result, errors: new Map([["target", error]]) });
      }
      // Drain the detached promise chain, including finally/catch; node:test also fails on unhandled rejections.
      await nextTurn();
      assert.equal(startup.shutdownListeners(), 0);
      if (shutdown) assert.equal(notify.mock.callCount(), 0);
      else {
        assert.equal(notify.mock.callCount(), 1);
        const [message, level] = notify.mock.calls[0].arguments;
        if (!rejected) assert.match(message, /providers\.target\b/);
        assert.ok(message.includes(error.message));
        assert.equal(level, "error");
      }
    });
  }
}

test("disposing an RPC SDK session without shutdown does not leave an unhandled refresh rejection", async (t) => {
  const { runtime } = await fixture("http://127.0.0.1:1");
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { target: {} } }),
  );
  const background = Promise.withResolvers<Awaited<ReturnType<ModelRegistry["refresh"]>>>();
  const refresh = ModelRegistry.prototype.refresh;
  const observed = t.mock.method(
    ModelRegistry.prototype,
    "refresh",
    function (this: ModelRegistry, options: Parameters<ModelRegistry["refresh"]>[0]) {
      if (options?.providers?.includes("target") && options.allowNetwork !== false)
        return background.promise;
      return refresh.call(this, options);
    },
  );
  const { session, errors } = await loadSession(runtime, true, [], "rpc");
  assert.deepEqual(errors, []);
  const signal = observed.mock.calls.find(
    ({ arguments: [options] }) =>
      options?.providers?.includes("target") && options.allowNetwork !== false,
  )?.arguments[0]?.signal;
  assert.ok(signal && !signal.aborted);
  session.dispose();
  assert.equal(signal.aborted, false);
  const warn = t.mock.method(console, "warn", () => {});
  background.reject(new Error("catalog unavailable after disposal"));
  await nextTurn();
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[1]), /stale after session replacement/);
});

test("inheritance reads providers registered by another extension from the real host registry", async () => {
  const { runtime, registry } = await fixture("http://127.0.0.1:1");
  const extension = join(directory, "other-extension.ts");
  await writeFile(
    extension,
    `export default function(pi) { pi.registerProvider("extension-source", { baseUrl: "http://127.0.0.1:1", api: "openai-responses", apiKey: "local", models: [{ id: "extension-model", name: "Extension model", contextWindow: 654321, maxTokens: 4096, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }); }`,
  );
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { target: { inherit: "extension-source" } } }),
  );
  const { errors } = await loadSession(runtime, true, [extension]);
  assert.equal(errors.length, 0, errors.join("\n"));
  await waitForState(() =>
    assert.equal(
      registry.find("target", "extension-model")?.contextWindow,
      654321,
      "target/extension-model was not published with the inherited context window",
    ),
  );
  registry.registerProvider("extension-source", {
    baseUrl: "http://127.0.0.1:1",
    api: "openai-responses",
    apiKey: "local",
    models: [
      {
        id: "next",
        name: "Next",
        contextWindow: 123456,
        maxTokens: 4096,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  await waitForState(() => {
    assert.equal(
      registry.find("target", "next")?.contextWindow,
      123456,
      "target/next was not published with the inherited context window",
    );
    assert.equal(
      registry.find("target", "extension-model"),
      undefined,
      "target/extension-model was not removed",
    );
  });
  registry.unregisterProvider("extension-source");
  // Pi may return the previous refresh result first. Wait until a refresh sees that the source was unregistered.
  await waitForState(async () => {
    const failed = await registry.refresh({
      providers: ["target"],
      allowNetwork: false,
    });
    assert.equal(failed.aborted, false);
    assert.ok(
      failed.errors.has("target"),
      "target refresh did not report the missing extension-source provider",
    );
  });
  assert.equal(registry.find("target", "next")?.contextWindow, 123456);
});
test("catalog registration preserves Pi retry policy and terminal inference errors", async () => {
  let status = 503;
  let errorType = "api_error";
  let requests = 0;
  const url = await server((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/responses");
    assert.equal(request.headers.authorization, "Bearer origin-secret");
    request.resume();
    requests++;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: {
          message: errorType === "api_error" ? "upstream failure" : "invalid model",
          type: errorType,
        },
      }),
    );
  });
  const { runtime } = await fixture(url);
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { origin: {} } }),
  );
  for (const withExtension of [false, true])
    for (const scenario of [
      { enabled: false, status: 503, requests: 1 },
      { enabled: true, status: 503, requests: 4 },
      // Pi recognizes a transient api_error even when a gateway returns HTTP 400.
      { enabled: true, status: 400, requests: 4 },
      {
        enabled: true,
        status: 400,
        requests: 1,
        type: "invalid_request_error",
      },
    ]) {
      status = scenario.status;
      errorType = scenario.type ?? "api_error";
      requests = 0;
      const { session, errors } = await loadSession(runtime, withExtension);
      assert.equal(errors.length, 0, errors.join("\n"));
      session.setAutoRetryEnabled(scenario.enabled);
      let retries = 0;
      session.subscribe((event) => {
        if (event.type === "auto_retry_start") retries++;
      });
      await session.prompt("Retry policy check");
      assert.equal(
        requests,
        scenario.requests,
        `extension=${withExtension}, retry=${scenario.enabled}, status=${scenario.status}`,
      );
      assert.equal(retries, scenario.requests - 1);
      const last = session.messages.at(-1);
      assert.ok(last?.role === "assistant");
      assert.equal(last.stopReason, "error");
    }
});
test("catalog registration preserves provider operations and non-chat models", async () => {
  let requests = 0;
  const url = await server((request, response) => {
    assert.equal(request.url, "/decisions");
    assert.equal(request.headers.authorization, "Bearer classifier-secret");
    request.resume();
    requests++;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        answers: [{ name: "allowed", type: "predicate", probability: 0.8 }],
      }),
    );
  });
  const { runtime, registry, config } = await fixture(url);
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        openai: { baseUrl: url, apiKey: "classifier-secret" },
      },
    }),
  );
  await registry.refresh({ allowNetwork: false });
  const original = registry.getProvider("openai");
  assert.ok(original?.classify);
  assert.ok(original.filterAllModels);
  const classifiers = registry.getModelsOfType("classifier", "openai");
  assert.ok(classifiers.length > 0);
  assert.ok(classifiers[0].baseUrl.startsWith(url));
  const question = {
    state: { input: "local" },
    questions: {
      allowed: {
        type: "bool" as const,
        instructions: "Check input",
        criteria: { true: "allowed", false: "denied" },
      },
    },
  };
  const baseline = await registry.classify(classifiers[0], question);
  assert.equal(baseline.stopReason, "stop");
  assert.deepEqual(baseline.answers, {
    allowed: { type: "bool", probability: 0.8 },
  });
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { openai: {} } }),
  );
  const { errors } = await loadSession(runtime);
  assert.equal(errors.length, 0, errors.join("\n"));
  assert.ok(registry.getProvider("openai")?.classify);
  assert.ok(registry.getProvider("openai")?.filterAllModels);
  assert.deepEqual(
    JSON.parse(JSON.stringify(registry.getModelsOfType("classifier", "openai"))),
    JSON.parse(JSON.stringify(classifiers)),
  );
  const classified = await registry.classify(classifiers[0], question);
  assert.equal(classified.stopReason, "stop");
  assert.deepEqual(classified.answers, baseline.answers);
  assert.equal(requests, 2);
});
test("missing configuration leaves host providers and models.json untouched", async () => {
  const { runtime, registry } = await fixture("http://127.0.0.1:1");
  const original = registry.getProvider("openai");
  const before = await readFile(join(directory, "models.json"));
  const { errors } = await loadSession(runtime);
  assert.equal(errors.length, 0, errors.join("\n"));
  assert.deepEqual(registry.getRegisteredProviderIds(), []);
  assert.equal(registry.getProvider("openai"), original);
  assert.deepEqual(await readFile(join(directory, "models.json")), before);
});
test("models.json accepts host BOM, comments and trailing commas without writing it", async () => {
  const { config } = await fixture("http://127.0.0.1:1");
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { target: { inherit: "origin" } } }),
  );
  const json = JSON.stringify(config);
  for (const content of [
    `\uFEFF${json}`,
    `// Pi configuration\n${json}`,
    json.replace(/}$/, ",}"),
    `\uFEFF// Pi configuration\r\n${json.replace(/}$/, ",\r\n}")}`,
  ]) {
    await writeFile(join(directory, "models.json"), content);
    const runtime = await ModelRuntime.create({
      modelsPath: join(directory, "models.json"),
      authPath: join(directory, "auth.json"),
      modelsStorePath: join(directory, "models-store.json"),
      allowModelNetwork: false,
    });
    assert.equal(runtime.getError(), undefined);
    const { errors } = await loadSession(runtime);
    assert.equal(errors.length, 0, errors.join("\n"));
    const registry = new ModelRegistry(runtime);
    const initial = registry.find("target", "test-model");
    assert.equal(initial?.contextWindow, 384000);
    assert.equal(await readFile(join(directory, "models.json"), "utf8"), content);
  }
});

test("discovery uses refresh credentials when the provider has no explicit authorization header", async () => {
  const url = await server((request, response) => {
    assert.equal(request.headers.authorization, "Bearer refresh-secret");
    response.end('[{"id":"discovered"}]');
  });
  const { registry, apis, config } = await fixture(url);
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        target: { ...config.providers.target, authHeader: false },
      },
    }),
  );
  await registry.refresh({ allowNetwork: false });
  const [model] = await resolveCatalog(
    "target",
    parseConfig({ providers: { target: {} } }),
    registry,
    apis,
    { ...context(), credential: { type: "api_key", key: "refresh-secret" } },
  );
  assert.equal(model.id, "discovered");
});

test("host reload removes old headers and applies new endpoint, credential and API to discovery", async () => {
  const seen: Array<{
    path: string | undefined;
    authorization: string | undefined;
    custom: string | string[] | undefined;
  }> = [];
  const url = await server((request, response) => {
    seen.push({
      path: request.url,
      authorization: request.headers.authorization,
      custom: request.headers["x-catalog-test"],
    });
    response.end('[{"id":"live"}]');
  });
  const { runtime, registry, config } = await fixture(url);
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({ providers: { target: {} } }),
  );
  const { errors } = await loadSession(runtime);
  assert.equal(errors.length, 0, errors.join("\n"));
  assert.equal(
    (await registry.refresh({ providers: ["target"], allowNetwork: true })).errors.size,
    0,
  );
  assert.equal(registry.find("target", "live")?.api, "openai-responses");
  await writeFile(
    join(directory, "models.json"),
    JSON.stringify({
      providers: {
        ...config.providers,
        target: {
          baseUrl: `${url}/changed`,
          api: "anthropic-messages",
          apiKey: "updated-secret",
        },
      },
    }),
  );
  const result = await registry.refresh({
    providers: ["target"],
    allowNetwork: true,
  });
  assert.equal(result.errors.size, 0);
  const model = registry.find("target", "live");
  assert.ok(model);
  assert.equal(model.api, "anthropic-messages");
  assert.equal(model.baseUrl, `${url}/changed`);
  assert.deepEqual(seen, [
    {
      path: "/v1/models",
      authorization: "Bearer target-secret",
      custom: "retained",
    },
    {
      path: "/changed/v1/models",
      authorization: "Bearer updated-secret",
      custom: undefined,
    },
  ]);
  const auth = await registry.getApiKeyAndHeaders(model);
  assert.ok(auth.ok);
  assert.equal(auth.apiKey, "updated-secret");
  assert.equal(auth.headers?.["x-catalog-test"], undefined);
});

test("a forced inheritance refresh reports source failure and retains the last catalog", async (t) => {
  let status = 200;
  let requests = 0;
  const url = await server((_request, response) => {
    requests++;
    response.writeHead(status).end('[{"id":"inherited"}]');
  });
  const { runtime, registry } = await fixture(url);
  await writeFile(
    join(directory, "model-catalog.json"),
    JSON.stringify({
      providers: { target: { inherit: "origin" }, origin: { catalogUrl: url } },
    }),
  );
  const { errors } = await loadSession(runtime);
  assert.deepEqual(errors, []);
  const sourceRefresh = t.mock.method(ModelRegistry.prototype, "refresh");
  const refresh = () =>
    registry.refresh({
      providers: ["target"],
      allowNetwork: true,
      force: true,
    });
  assert.equal((await refresh()).errors.size, 0);
  assert.ok(
    sourceRefresh.mock.calls.some(
      ({ arguments: [options] }) =>
        options?.providers?.length === 1 &&
        options.providers[0] === "origin" &&
        options.force === true,
    ),
    "the forced target refresh did not also force its source refresh",
  );
  const inherited = registry.find("target", "inherited");
  assert.ok(inherited);
  assert.equal(requests, 1);

  status = 503;
  const result = await refresh();
  assert.equal(requests, 2);
  assert.match(result.errors.get("target")?.message ?? "", /HTTP 503/);
  assert.deepEqual(registry.find("target", "inherited"), inherited);
});
