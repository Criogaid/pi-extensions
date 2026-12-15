import {
  appendAssistantMessageDiagnostic,
  lazyStream,
  type AssistantMessage,
  type SimpleStreamOptions,
  type Api,
  type StreamFunction,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { websocketRoute, record, type ResponsesModel } from "./request.ts";
import { transportSession, withTurnState, turnHeaders } from "./session.ts";
import { Recovery } from "./recovery.ts";
import { ResponsesSse } from "./sse.ts";

const responses = openAIResponsesApi();
// The SDK sets a wall-clock timer around fetch. A WS may keep making progress
// for much longer than one idle interval. Use Node's largest timer here.
const SDK_TIMEOUT_MS = 2_147_483_647;

async function post(
  url: RequestInfo | URL,
  init: RequestInit,
  options: SimpleStreamOptions,
  recovery: Recovery,
) {
  const { signal } = recovery.state;
  signal?.throwIfAborted();
  const headers = turnHeaders(
    new Headers(init.headers),
    options,
    recovery.turn,
  );
  const deadline = new AbortController();
  const timer = options.timeoutMs
    ? setTimeout(() => deadline.abort(), options.timeoutMs)
    : undefined;
  try {
    recovery.remaining--;
    return await (options.fetch ?? globalThis.fetch)(url, {
      ...init,
      headers,
      signal: signal
        ? AbortSignal.any([signal, deadline.signal])
        : deadline.signal,
    });
  } catch (error) {
    if (deadline.signal.aborted && !signal?.aborted)
      throw new Error(
        `Codex SSE response headers timed out after ${options.timeoutMs}ms`,
        { cause: error },
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function timeout(name: string, ms: number | undefined) {
  if (ms === undefined) return;
  if (!Number.isFinite(ms) || ms < 0)
    throw new Error(`${name} must be a non-negative number of milliseconds`);
  return Math.floor(ms);
}

function bridge(model: ResponsesModel, input: SimpleStreamOptions) {
  const options = {
    ...input,
    timeoutMs: timeout("timeoutMs", input.timeoutMs),
    websocketConnectTimeoutMs: timeout(
      "websocketConnectTimeoutMs",
      input.websocketConnectTimeoutMs,
    ),
  };
  const session = transportSession(options);
  const timeoutHeader = "x-stainless-timeout";
  const customTimeout = [model.headers, options.headers].some((headers) =>
    Object.keys(headers ?? {}).some(
      (key) => key.toLowerCase() === timeoutHeader,
    ),
  );
  let recovery: Recovery | undefined;
  const sse = new ResponsesSse();
  let frames: ReturnType<Recovery["frames"]> | undefined;
  let http = false;
  let originalHeaders: Headers | undefined;
  let failure: { error: unknown } | undefined;
  let endTurn: boolean | undefined;
  const hooks: SimpleStreamOptions = {
    ...options,
    signal: session.signal,
    timeoutMs: SDK_TIMEOUT_MS,
    // Keep the SDK's timeout header identical to direct SSE despite the internal timer.
    headers: customTimeout
      ? options.headers
      : {
          [timeoutHeader]: options.timeoutMs
            ? String(Math.trunc(options.timeoutMs / 1000))
            : null,
          ...options.headers,
        },
    async fetch(url, init) {
      try {
        if (typeof init?.body !== "string")
          throw new Error("Expected a JSON Responses request");
        if (!recovery) {
          recovery = new Recovery(
            model,
            options,
            websocketRoute(url, init),
            session,
          );
          const body: unknown = JSON.parse(init.body);
          if (!record(body))
            throw new Error("Expected a Responses request object");
          frames = recovery.frames(body, Buffer.byteLength(init.body));
          const first = await frames.next();
          if (!first.done) return sse.fromSocket(first.value, frames);
          http = true;
        }
        const response = await post(url, init, options, recovery);
        originalHeaders = response.headers;
        if (response.ok) return sse.fromHttp(response);
        // Pi owns HTTP backoff, Retry-After and status handling. Stop its retry
        // loop at the shared send limit, including frames spent before HTTP.
        const exhausted = recovery.remaining <= 0;
        // Some gateways use 429 for a hard account limit as well as throttling.
        const quota =
          !exhausted &&
          (options.maxRetries ?? 0) > 0 &&
          response.status === 429 &&
          /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|usage_limit_reached|usage_not_included/i.test(
            await response.clone().text(),
          );
        if (exhausted || quota) {
          const headers = new Headers(response.headers);
          headers.set("x-should-retry", "false");
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
        return response;
      } catch (error) {
        if (
          http &&
          recovery &&
          options.maxRetries !== undefined &&
          recovery.remaining > 0
        )
          throw error;
        // A rejected fetch becomes a retryable SDK connection error. Surface
        // non-retryable failures outside Pi's request loop, before "start".
        failure = { error };
        return new Response(null);
      }
    },
    async onResponse(response) {
      if (failure) throw failure.error;
      if (http)
        await options.onResponse?.(
          originalHeaders
            ? { ...response, headers: Object.fromEntries(originalHeaders) }
            : response,
          model,
        );
    },
    async onProviderStreamEvent(event) {
      const error = recovery?.terminalError;
      if (error && record(event) && event.type === error.event.type) {
        await options.onProviderStreamEvent?.(error.event, model);
        throw new Error(error.message);
      }
      await options.onProviderStreamEvent?.(sse.original(event), model);
      if (!record(event)) return;
      if (
        (event.type === "response.completed" ||
          event.type === "response.incomplete") &&
        record(event.response) &&
        typeof event.response.end_turn === "boolean"
      )
        endTurn = event.response.end_turn;
    },
  };
  return {
    hooks,
    async finish(message: AssistantMessage, success: boolean) {
      await frames?.return();
      if (!recovery) return;
      recovery.finish(success);
      if (endTurn !== undefined) message.endTurn = endTurn;
      for (const diagnostic of recovery.diagnostics)
        appendAssistantMessageDiagnostic(message, diagnostic);
    },
  };
}

export const stream: StreamFunction<Api, SimpleStreamOptions> = (
  model,
  context,
  options = {},
) => {
  if (!options.transport || options.transport === "sse")
    return responses.streamSimple(
      model,
      context,
      withTurnState(model, options),
    );
  return lazyStream(model, async () => forward(), undefined, options.signal);
  async function* forward() {
    const transport = bridge(model, options);
    const source = responses.streamSimple(model, context, transport.hooks);
    for await (const event of source) {
      if (event.type === "done") await transport.finish(event.message, true);
      else if (event.type === "error")
        await transport.finish(event.error, false);
      yield event;
    }
  }
};
