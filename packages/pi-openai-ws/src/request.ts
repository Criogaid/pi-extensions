import {
  clampThinkingLevel,
  getIdentityHeaders,
  uuidv7,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";

export type ResponsesModel = Model<"openai-responses">;
export const TURN_STATE = "x-codex-turn-state";
const CACHE_KEY_MAX_CHARS = 64;
const REWRITTEN = Symbol.for("@criogaid/pi-codex-reasoning-effort/rewritten");

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type Body = Record<string, unknown> & { input: readonly unknown[] };

export function isBody(value: unknown): value is Body {
  return record(value) && Array.isArray(value.input);
}

function fixTools(tools: unknown) {
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    if (record(tool) && tool.strict === false) tool.strict = null;
  }
}

// Pi emits every effort before its output, then the current effort at the end.
// The gateway pins the first one at request level and needs only changes in input.
function shape(payload: unknown) {
  if (!isBody(payload))
    throw new Error("Expected Responses input to be an array");
  let previous: string | undefined;
  fixTools(payload.tools);
  payload.input = payload.input.filter((item) => {
    if (!record(item)) return true;
    fixTools(item.tools);
    if (item.type !== "configuration_update" || !record(item.reasoning))
      return true;
    const effort = item.reasoning.effort;
    if (typeof effort !== "string" || effort === previous) return false;
    const first = previous === undefined;
    previous = effort;
    if (first) {
      payload.reasoning = { effort, summary: "auto" };
      Object.assign(payload, { [REWRITTEN]: true });
    }
    return !first;
  });
  if (record(payload.reasoning)) payload.reasoning.summary = "auto";
  delete payload.prompt_cache_retention;
  delete payload.prompt_cache_options;
  payload.text = { verbosity: "low" };
  payload.include = ["reasoning.encrypted_content"];
  payload.tool_choice ??= "auto";
  payload.parallel_tool_calls = true;
  return payload;
}

export function gatewayRequest(
  model: ResponsesModel,
  options: SimpleStreamOptions,
) {
  const level = options.reasoning
    ? clampThinkingLevel(model, options.reasoning)
    : "off";
  // Pi omits configuration updates for off. Use a request-local level so Pi
  // also records the native value on the assistant message for future replay.
  const off =
    level === "off" && model.reasoning && model.thinkingLevelMap?.off !== null;
  const target: ResponsesModel = {
    ...model,
    compat: {
      ...model.compat,
      supportsStrictMode: model.compat?.supportsStrictMode ?? true,
      promptCacheKeyMode: "auto",
    },
    thinkingLevelMap: off
      ? {
          ...model.thinkingLevelMap,
          minimal: model.thinkingLevelMap?.off ?? "none",
        }
      : model.thinkingLevelMap,
    // The gateway request has never included arbitrary sampling overrides.
    samplingParams: undefined,
    samplingParamsByThinkingLevel: undefined,
  };
  const reasoning = off ? "minimal" : level === "off" ? undefined : level;
  return {
    target,
    reasoning,
    async onPayload(raw: unknown) {
      const body = shape(raw);
      const replacement = await options.onPayload?.(body, model);
      return replacement === undefined ? body : replacement;
    },
  };
}

export function digest(parts: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function hasTurnOverride(options: SimpleStreamOptions) {
  return Object.keys(options.headers ?? {}).some(
    (k) => k.toLowerCase() === TURN_STATE,
  );
}

export function gatewayRoute(
  model: ResponsesModel,
  options: SimpleStreamOptions,
) {
  if (!options.apiKey)
    throw new Error(`No API key for provider: ${model.provider}`);
  const url = new URL(model.baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + "/responses";
  const http = url.href;
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const headers = new Headers({
    originator: "pi",
    ...getIdentityHeaders(model, options.identity),
  });
  for (const source of [model.headers, options.headers]) {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
  }
  headers.set("authorization", `Bearer ${options.apiKey}`);
  const id = options.cacheRetention === "none" ? undefined : options.sessionId;
  // Match the prompt cache key's Unicode length limit, even if a hook rewrites the body.
  const session = id && Array.from(id).slice(0, CACHE_KEY_MAX_CHARS).join("");
  const correlation = session || uuidv7();
  const sse = new Headers(headers);
  sse.set("openai-beta", "responses=experimental");
  sse.set("accept", "text/event-stream");
  sse.set("content-type", "application/json");
  if (session) {
    sse.set("session-id", session);
    sse.set("x-client-request-id", session);
  }
  const supplied = headers.get(TURN_STATE);
  headers.delete(TURN_STATE);
  headers.delete("accept");
  headers.delete("content-type");
  headers.set("openai-beta", "responses_websockets=2026-02-06");
  headers.set("session-id", correlation);
  headers.set("x-client-request-id", correlation);
  return {
    http,
    sse,
    supplied,
    ws: url.href,
    headers,
    id,
    key: digest([url.href, ...headers]),
  };
}

export type Route = ReturnType<typeof gatewayRoute>;
