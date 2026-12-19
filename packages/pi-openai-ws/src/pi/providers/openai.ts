import {
  appendAssistantMessageDiagnostic,
  lazyStream,
  type Api,
  type SimpleStreamOptions,
  type StreamFunction,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { websocketRoute, record } from "../request.ts";
import { transportSession, withTurnState, turnHeaders } from "../session.ts";
import { Recovery } from "../recovery.ts";
import { ResponsesSse } from "../sse.ts";

const responses = openAIResponsesApi();
// WS progress resets the idle timer. The SDK timer covers the whole wait
// for the first visible event, so keep it out of the way on this leg only.
const MAX_TIMER_MS = 2_147_483_647;

function connectTimeout(ms: number | undefined) {
  if (ms === undefined) return;
  if (!Number.isFinite(ms) || ms < 0)
    throw new Error("websocketConnectTimeoutMs must be a non-negative number of milliseconds");
  if (ms > MAX_TIMER_MS)
    throw new Error(`websocketConnectTimeoutMs must not exceed ${MAX_TIMER_MS} milliseconds`);
  return Math.floor(ms);
}

export const stream: StreamFunction<Api, SimpleStreamOptions> = (model, context, options = {}) => {
  if (!options.transport || options.transport === "sse")
    return responses.streamSimple(model, context, withTurnState(model, options));
  return lazyStream(model, async () => forward(), undefined, options.signal);

  async function* forward() {
    // Node turns overflowing timers into 1 ms waits. Validate before opening a socket.
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && timeoutMs > MAX_TIMER_MS)
      throw new Error(`timeoutMs must not exceed ${MAX_TIMER_MS} milliseconds`);
    const websocketConnectTimeoutMs = connectTimeout(options.websocketConnectTimeoutMs);
    const session = transportSession(options);
    const sse = new ResponsesSse();
    const stopSocket = new AbortController();
    let recovery: Recovery | undefined;
    let frames: ReturnType<Recovery["frames"]> | undefined;
    let failure: { error: unknown } | undefined;
    let fallback: Record<string, unknown> | undefined;
    let endTurn: boolean | undefined;

    async function observe(event: unknown) {
      await options.onProviderStreamEvent?.(sse.original(event), model);
      if (
        record(event) &&
        (event.type === "response.completed" || event.type === "response.incomplete") &&
        record(event.response) &&
        typeof event.response.end_turn === "boolean"
      )
        endTurn = event.response.end_turn;
    }

    const socketStream = responses.streamSimple(model, context, {
      ...options,
      // Recovery owns WS retries. Keep SDK validation of invalid timeouts.
      maxRetries: 0,
      timeoutMs:
        timeoutMs === undefined || (Number.isInteger(timeoutMs) && timeoutMs >= 0)
          ? MAX_TIMER_MS
          : timeoutMs,
      signal: session.signal
        ? AbortSignal.any([session.signal, stopSocket.signal])
        : stopSocket.signal,
      onProviderStreamEvent: observe,
      onResponse() {
        // Only the actual 101 handshake is visible to the caller.
        if (failure) throw failure.error;
      },
      async fetch(url, init) {
        try {
          if (typeof init?.body !== "string") throw new Error("Expected a JSON Responses request");
          const body: unknown = JSON.parse(init.body);
          if (!record(body)) throw new Error("Expected a Responses request object");
          recovery = new Recovery(
            model,
            { ...options, websocketConnectTimeoutMs },
            websocketRoute(url, init),
            session,
          );
          frames = recovery.frames(body, Buffer.byteLength(init.body));
          const first = await frames.next();
          if (!first.done) return sse.fromSocket(first.value, frames, observe);
          fallback = body;
        } catch (error) {
          // Surface WS and observer failures before start without SDK connection wrapping.
          failure = { error };
          return new Response(null);
        }
        // No output was committed. Retire this private SDK request before HTTP.
        stopSocket.abort();
        throw stopSocket.signal.reason;
      },
    });

    async function* selectedStream() {
      for await (const event of socketStream) {
        if (!fallback || !recovery || event.type !== "error") {
          yield event;
          continue;
        }
        // Pi fixes the retry count and timeout before fetch. Start HTTP with
        // the remaining budget and reuse the already prepared payload so the
        // caller's onPayload runs exactly once.
        const { remaining, turn } = recovery;
        const http = responses.streamSimple(model, context, {
          ...options,
          signal: session.signal,
          maxRetries: options.maxRetries === undefined ? undefined : remaining - 1,
          onPayload: () => fallback,
          onProviderStreamEvent: observe,
          async fetch(url, init = {}) {
            const response = await (options.fetch ?? globalThis.fetch)(url, {
              ...init,
              headers: turnHeaders(new Headers(init.headers), options, turn),
            });
            return response.ok ? sse.fromHttp(response) : response;
          },
        });
        // Keep the original start time and let Pi's outer stream measure
        // the whole request, including the time spent on WS.
        for await (const next of http) {
          if (next.type === "start") next.partial.timestamp = event.error.timestamp;
          if (next.type === "done" || next.type === "error") {
            const message = next.type === "done" ? next.message : next.error;
            message.timestamp = event.error.timestamp;
            delete message.durationMs;
          }
          yield next;
        }
        return;
      }
    }

    for await (const event of selectedStream()) {
      if (event.type === "done" || event.type === "error") {
        await frames?.return();
        recovery?.finish(event.type === "done");
        const message = event.type === "done" ? event.message : event.error;
        if (endTurn !== undefined) message.endTurn = endTurn;
        for (const diagnostic of recovery?.diagnostics ?? [])
          appendAssistantMessageDiagnostic(message, diagnostic);
      }
      yield event;
    }
  }
};
