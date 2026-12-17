import { join, resolve } from "node:path";
import {
  isModelType,
  type AnyModel,
  type Model,
  type Api,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ModelRegistry,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { apiConfig, resolveCatalog } from "./catalog.ts";
import { parseConfig, readJson } from "./config.ts";
import { readPluginConfig } from "./generated/config.ts";
import { stripBom, stripJsonComments } from "./host.ts";

type ProviderModels = NonNullable<ProviderConfig["models"]>;

function modelDefinition(
  model: AnyModel,
  routing: ReturnType<typeof apiConfig>[string] | undefined,
): ProviderModels[number] {
  if (!isModelType(model, "chat")) return model;
  // 配置式目录需要显式 API 和端点；每次刷新都取当前配置，不沿用上次解析结果。
  const {
    provider: _provider,
    baseUrl,
    headers: _headers,
    api: modelApi,
    ...entry
  } = model;
  return {
    ...entry,
    api: routing?.api ?? modelApi,
    baseUrl: routing?.baseUrl ?? baseUrl,
  };
}

function providerError(id: string, error: unknown): string {
  const path = `providers.${id}`;
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith(`${path}:`) || message.startsWith(`${path}.`)
    ? message
    : `${path}: ${message}`;
}

export default async function modelCatalog(pi: ExtensionAPI): Promise<void> {
  const agentDir = getAgentDir();
  const config = readPluginConfig({
    baseDir: agentDir,
    plugin: "pi-model-catalog",
    legacyFile: resolve(agentDir, "model-catalog.json"),
    parse: parseConfig,
  });
  if (!config) return;
  const ids: string[] = [];
  const include = (id: string) => {
    if (ids.includes(id)) return;
    const parent = config.providers[id]?.inherit;
    if (parent && config.providers[parent]) include(parent);
    ids.push(id);
  };
  for (const id of Object.keys(config.providers)) include(id);
  if (ids.length === 0) return;
  const readApis = async () =>
    apiConfig(
      (await readJson(join(agentDir, "models.json"), (text) =>
        JSON.parse(stripJsonComments(stripBom(text))),
      )) ?? { providers: {} },
    );
  const installed = new WeakSet<ModelRegistry>();
  pi.on("session_start", async (_event, ctx) => {
    const registry = ctx.modelRegistry;
    if (installed.has(registry)) return;
    const signal = ctx.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const initialApis = await readApis();
    const registered: string[] = [];
    const failures: string[] = [];
    for (const id of ids) {
      signal.throwIfAborted();
      try {
        const original = registry.getProvider(id);
        if (!original)
          throw new Error(`providers.${id}: 需要先在 models.json 配置提供商`);
        const native = registry.getRegisteredNativeProvider(id);
        let models: readonly Model<Api>[] = original.getModels();
        if (config.providers[id]?.inherit) {
          // 注册前取得来源快照；原生注册排队的异步刷新不会留下空的初始目录。
          models = await resolveCatalog(id, config, registry, initialApis, {
            allowNetwork: false,
            signal,
          });
          signal.throwIfAborted();
        }
        const nonChat = () =>
          (native ?? original)
            .getAllModels?.()
            .filter((model) => !isModelType(model, "chat")) ?? [];
        const definitions: ProviderModels = [...models, ...nonChat()].map(
          (model) => modelDefinition(model, initialApis[id]),
        );
        const refresh = async (context: RefreshModelsContext) => {
          const apis = await readApis();
          const inherit = config.providers[id]?.inherit;
          let updated: readonly Model<Api>[];
          if (!inherit && !context.allowNetwork) {
            updated =
              context.stored?.models.filter((model) =>
                isModelType(model, "chat"),
              ) ?? models;
          } else {
            updated = await resolveCatalog(id, config, registry, apis, context);
          }
          const entries = [...updated, ...nonChat()].map((model) =>
            modelDefinition(model, apis[id]),
          );
          // 发布时一并更新配置式目录，使 Pi 重新组合后仍能在刷新失败时保留最近结果。
          await context.publish({
            ...(!inherit && context.allowNetwork
              ? { persist: { models: [...updated], checkedAt: Date.now() } }
              : {}),
            update: () => {
              models = updated;
              definitions.splice(0, definitions.length, ...entries);
            },
          });
          return definitions;
        };
        if (native) {
          // 原生扩展只换目录方法；端点、认证和覆盖项由宿主在外层重新组合。
          pi.registerProvider({
            ...native,
            getModels: () => models,
            getAllModels: () => [...models, ...nonChat()],
            refreshModels: async (context) => {
              await refresh(context);
            },
          });
        } else {
          // 配置式注册保留 Pi 的底层实现，不把已合并配置的 provider 再包装一层。
          pi.registerProvider(id, {
            models: definitions,
            refreshModels: refresh,
          });
        }
        registered.push(id);
      } catch (error) {
        signal.throwIfAborted();
        failures.push(providerError(id, error));
      }
    }
    signal.throwIfAborted();
    installed.add(registry);
    if (registered.length > 0) {
      await registry.refresh({
        providers: registered,
        allowNetwork: false,
        signal: ctx.signal,
      });
      signal.throwIfAborted();
    }
    if (ctx.mode === "rpc" && registered.length > 0) {
      // Pi 的 RPC 启动刷新早于 session_start；新目录在注册后补进同一个原生流程。
      void registry
        .refresh({ providers: registered })
        .then((result) => {
          if (!result.aborted)
            for (const [id, error] of result.errors)
              ctx.ui.notify(providerError(id, error), "error");
        })
        .catch((error: unknown) => {
          ctx.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error",
          );
        });
    }
    if (failures.length > 0) throw new Error(failures.join("\n"));
  });
}
