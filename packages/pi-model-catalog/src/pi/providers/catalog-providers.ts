import { join } from "node:path";
import {
  isModelType,
  type AnyModel,
  type Model,
  type Api,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { apiConfig, resolveCatalog } from "../catalog.ts";
import { type Config, readJson } from "../config.ts";
import { stripBom, stripJsonComments } from "../host.ts";

type ProviderModels = NonNullable<ProviderConfig["models"]>;

function modelDefinition(
  model: AnyModel,
  routing: ReturnType<typeof apiConfig>[string] | undefined,
): ProviderModels[number] {
  if (!isModelType(model, "chat")) return model;
  // Configured catalogs require an explicit API and endpoint. Read the current settings on every refresh.
  const { provider: _provider, baseUrl, headers: _headers, api: modelApi, ...entry } = model;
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

/** Registers each configured catalog, parents first, when a session starts. */
export function registerCatalogProviders(pi: ExtensionAPI, agentDir: string, config: Config): void {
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
          throw new Error(`providers.${id}: configure the provider in models.json first`);
        const native = registry.getRegisteredNativeProvider(id);
        let models: readonly Model<Api>[] = original.getModels();
        if (config.providers[id]?.inherit) {
          // Snapshot the source before registration so the catalog starts populated while Pi queues the async refresh.
          models = await resolveCatalog(id, config, registry, initialApis, {
            allowNetwork: false,
            signal,
          });
          signal.throwIfAborted();
        }
        const nonChat = () =>
          (native ?? original).getAllModels?.().filter((model) => !isModelType(model, "chat")) ??
          [];
        const definitions: ProviderModels = [...models, ...nonChat()].map((model) =>
          modelDefinition(model, initialApis[id]),
        );
        const refresh = async (context: RefreshModelsContext) => {
          const apis = await readApis();
          const inherit = config.providers[id]?.inherit;
          let updated: readonly Model<Api>[];
          if (!inherit && !context.allowNetwork) {
            updated =
              context.stored?.models.filter((model) => isModelType(model, "chat")) ?? models;
          } else {
            updated = await resolveCatalog(id, config, registry, apis, context);
          }
          const entries = [...updated, ...nonChat()].map((model) =>
            modelDefinition(model, apis[id]),
          );
          // Update the configured catalog on publish so Pi retains the last successful result if a refresh fails after Pi rebuilds the provider.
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
          // Replace only the native provider's catalog methods. Pi reapplies the endpoint, authentication, and overrides.
          pi.registerProvider({
            ...native,
            getModels: () => models,
            getAllModels: () => [...models, ...nonChat()],
            refreshModels: async (context) => {
              await refresh(context);
            },
          });
        } else {
          // Use config-based registration to keep Pi's underlying implementation and avoid wrapping the already configured provider again.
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
      // Pi's RPC startup refresh runs before session_start. Run the same refresh for newly registered catalogs.
      const startup = new AbortController();
      const unsubscribe = pi.on("session_shutdown", (_event, closing) => {
        if (closing.modelRegistry === registry) startup.abort();
      });
      const notify = (message: string) => {
        if (!startup.signal.aborted) ctx.ui.notify(message, "error");
      };
      void registry
        .refresh({ providers: registered, signal: startup.signal })
        .then(
          (result) => {
            if (!result.aborted)
              for (const [id, error] of result.errors) notify(providerError(id, error));
          },
          (error: unknown) => notify(error instanceof Error ? error.message : String(error)),
        )
        .finally(unsubscribe)
        .catch((error: unknown) => {
          // Direct SDK disposal can invalidate the UI without emitting session_shutdown.
          console.warn("pi-model-catalog could not report the RPC refresh error:", error);
        });
    }
    if (failures.length > 0) throw new Error(failures.join("\n"));
  });
}
