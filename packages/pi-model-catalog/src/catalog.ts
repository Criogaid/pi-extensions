import type {
  Api,
  Model,
  ModelCost,
  ModelInputLimits,
  ModelInputModality,
  ModelPromptCache,
  RefreshModelsContext,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import type { ProviderCompat } from "@earendil-works/pi-ai/providers/compat-schema";
import {
  ProviderCompatSchema,
  MODEL_THINKING_LEVELS,
  ModelCostSchema,
  ModelInputLimitsSchema,
  ModelInputModalitySchema,
  ModelPromptCacheSchema,
  ThinkingLevelMapSchema,
} from "./host.ts";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as Value from "typebox/value";
import { type Config, parse } from "./config.ts";

const REQUEST_TIMEOUT_MS = 10_000;
// Keep these defaults in sync with README.md#unknown-models.
const UNKNOWN_MODEL_DEFAULTS = {
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
} satisfies Partial<Model<Api>>;
const EntrySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  type: Type.Optional(Type.Enum(["chat", "image", "classifier", "model"])),
  name: Type.Optional(Type.String({ minLength: 1 })),
  display_name: Type.Optional(Type.String({ minLength: 1 })),
  api: Type.Optional(Type.String({ minLength: 1 })),
  reasoning: Type.Optional(Type.Boolean()),
  // Pi 1.10 generates JSON Schema with pi-schema. Keep the host's validation rules and supply the matching static type for TypeBox.
  input: Type.Optional(
    Type.Array(Type.Unsafe<ModelInputModality>(ModelInputModalitySchema)),
  ),
  inputLimits: Type.Optional(
    Type.Unsafe<ModelInputLimits>(ModelInputLimitsSchema),
  ),
  cost: Type.Optional(Type.Unsafe<ModelCost>(ModelCostSchema)),
  promptCache: Type.Optional(
    Type.Unsafe<ModelPromptCache>(ModelPromptCacheSchema),
  ),
  thinkingLevelMap: Type.Optional(
    Type.Unsafe<ThinkingLevelMap>(ThinkingLevelMapSchema),
  ),
  contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
  samplingParams: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  samplingParamsByThinkingLevel: Type.Optional(
    Type.Partial(
      Type.Record(
        Type.Enum(MODEL_THINKING_LEVELS),
        Type.Record(Type.String(), Type.Unknown()),
      ),
    ),
  ),
  compat: Type.Optional(Type.Unsafe<ProviderCompat>(ProviderCompatSchema)),
});
const PayloadSchema = Type.Union([
  Type.Array(Type.Unknown()),
  Type.Object({ models: Type.Array(Type.Unknown()) }),
  Type.Object({ data: Type.Array(Type.Unknown()) }),
]);
const ApiConfigSchema = Type.Object({
  providers: Type.Record(
    Type.String(),
    Type.Object({
      api: Type.Optional(Type.String()),
      baseUrl: Type.Optional(Type.String()),
    }),
  ),
});

export function apiConfig(value: unknown) {
  return parse(ApiConfigSchema, value, "models.json").providers;
}

type ApiConfig = ReturnType<typeof apiConfig>;

export function catalogModels(
  value: unknown,
  provider: string,
  baseUrl: string,
  api: Api | undefined,
  knownModels: readonly Model<Api>[],
): Model<Api>[] {
  const payload = parse(PayloadSchema, value, "catalog");
  const entries = Array.isArray(payload)
    ? payload
    : "data" in payload
      ? "models" in payload && Array.isArray(payload.models)
        ? payload.models
        : payload.data
      : payload.models;
  const models = new Map<string, Model<Api>>();
  for (const [index, raw] of entries.entries()) {
    if (
      typeof raw === "object" &&
      raw !== null &&
      "type" in raw &&
      (raw.type === "image" || raw.type === "classifier")
    )
      continue;
    const { display_name: displayName, ...entry } = parse(
      EntrySchema,
      Value.Clean(EntrySchema, structuredClone(raw)),
      `catalog[${index}]`,
    );
    const known = knownModels.find((model) => model.id === entry.id);
    const modelApi = api ?? entry.api ?? known?.api;
    if (!modelApi)
      throw new Error(
        `catalog[${index}].api: specify the API in models.json or the catalog`,
      );
    models.set(entry.id, {
      ...UNKNOWN_MODEL_DEFAULTS,
      ...known,
      ...entry,
      type: "chat",
      name: entry.name ?? displayName ?? known?.name ?? entry.id,
      api: modelApi,
      provider,
      baseUrl,
      headers: undefined,
    });
  }
  return [...models.values()];
}

export async function resolveCatalog(
  provider: string,
  config: Config,
  registry: ModelRegistry,
  apis: ApiConfig,
  context: Pick<
    RefreshModelsContext,
    "allowNetwork" | "signal" | "force" | "baseUrl" | "credential"
  >,
): Promise<Model<Api>[]> {
  const target = registry.getProvider(provider);
  if (!target?.baseUrl)
    throw new Error(
      `providers.${provider}.baseUrl: configure the endpoint in models.json first`,
    );
  const source = config.providers[provider];
  const baseUrl = context.baseUrl ?? target.baseUrl;
  let payload: unknown;
  if (source?.inherit) {
    const result = await registry.refresh({
      providers: [source.inherit],
      allowNetwork: context.allowNetwork,
      force: context.force,
      signal: context.signal,
    });
    const error = result.errors.get(source.inherit);
    if (error) throw error;
    if (!registry.getProvider(source.inherit))
      throw new Error(
        `providers.${provider}.inherit: source provider does not exist`,
      );
    payload = registry
      .getAll()
      .filter((model) => model.provider === source.inherit);
  } else if (!context.allowNetwork) {
    payload = registry.getAll().filter((model) => model.provider === provider);
  } else {
    const auth = source?.catalogUrl
      ? undefined
      : await registry.getProviderAuth(provider);
    const url = source?.catalogUrl
      ? new URL(source.catalogUrl)
      : new URL(auth?.auth.baseUrl ?? baseUrl);
    if (!source?.catalogUrl) {
      const api = apis[provider]?.api ?? target.getModels()[0]?.api;
      const path = api === "anthropic-messages" ? "v1/models" : "models";
      url.pathname = `${url.pathname.replace(/\/$/, "")}/${path}`;
    }
    const headers = new Headers({ accept: "application/json" });
    for (const [key, value] of Object.entries(auth?.auth.headers ?? {})) {
      if (value !== null) headers.set(key, value);
    }
    const apiKey =
      context.credential?.type === "api_key"
        ? (context.credential.key ?? auth?.auth.apiKey)
        : auth?.auth.apiKey;
    if (
      !source?.catalogUrl &&
      apiKey &&
      !Object.keys(auth?.auth.headers ?? {}).some(
        (key) => key.toLowerCase() === "authorization",
      )
    ) {
      headers.set("authorization", `Bearer ${apiKey}`);
    }
    const response = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.any([
        context.signal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ]),
    });
    if (!response.ok)
      throw new Error(
        `providers.${provider}: failed to fetch the model catalog (HTTP ${response.status})`,
      );
    payload = await response.json();
  }
  const known = [
    ...registry.getAll().filter((model) => model.provider === provider),
    ...registry.getAll(),
  ];
  return catalogModels(payload, provider, baseUrl, apis[provider]?.api, known);
}
