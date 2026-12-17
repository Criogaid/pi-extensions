import { createHash } from "node:crypto";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";

export type ResponsesModel = Model<Api>;
export const TURN_STATE = "x-codex-turn-state";

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type Body = Record<string, unknown> & { input: readonly unknown[] };

export function isBody(value: Record<string, unknown>): value is Body {
  return Array.isArray(value.input);
}

export function digest(parts: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function hasTurnOverride(options: SimpleStreamOptions) {
  return Object.keys(options.headers ?? {}).some(
    (k) => k.toLowerCase() === TURN_STATE,
  );
}

// A reused connection spans multiple request IDs and traces.
const REQUEST_HEADERS = new Set([
  "x-client-request-id",
  "x-request-id",
  "request-id",
  "idempotency-key",
  "traceparent",
  "tracestate",
]);

export function websocketRoute(input: RequestInfo | URL, init: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const headers = new Headers(init.headers);
  const supplied = headers.get(TURN_STATE);
  headers.delete(TURN_STATE);
  headers.delete("accept");
  headers.delete("content-type");
  headers.delete("content-length");
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-stainless-")) headers.delete(name);
  }
  if (!headers.has("originator")) headers.set("originator", "pi");
  headers.set("openai-beta", "responses_websockets=2026-02-06");
  const stable = [...headers].filter(([name]) => !REQUEST_HEADERS.has(name));
  // Pi configures its HTTP dispatcher through the process proxy environment.
  // Match its HTTPS fallback to HTTP_PROXY; Node's Agent handles NO_PROXY.
  const http = process.env.http_proxy ?? process.env.HTTP_PROXY;
  const proxy =
    url.protocol === "wss:"
      ? (process.env.https_proxy ?? process.env.HTTPS_PROXY) || http
      : http;
  const proxyEnv = proxy
    ? {
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        NO_PROXY: process.env.no_proxy ?? process.env.NO_PROXY,
      }
    : undefined;
  return {
    ws: url.href,
    headers,
    supplied,
    proxyEnv,
    key: digest([url.href, proxyEnv, ...stable]),
  };
}

export type Route = ReturnType<typeof websocketRoute>;
