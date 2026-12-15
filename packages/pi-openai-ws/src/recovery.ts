import {
  createAssistantMessageDiagnostic,
  type AssistantMessageDiagnostic,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { continuationBody, responseContinuation } from "./continuation.ts";
import {
  hasTurnOverride,
  record,
  TURN_STATE,
  isBody,
  type ResponsesModel,
  type Route,
} from "./request.ts";
import { currentTurn, observeTurn, type transportSession } from "./session.ts";
import {
  connect,
  exchange,
  TransportFailure,
  type WireEvent,
  type Connection,
} from "./socket.ts";

const MAX_REBUILDS = 2;
const LIMIT_CODE = "websocket_connection_limit_reached";
const MISSING_PARENT = "previous_response_not_found";

function nonempty(value: unknown) {
  return typeof value === "string" && value.length > 0;
}

function visible(event: WireEvent) {
  const { type, item, part } = event;
  if (type.startsWith("response.output_item.") && record(item)) {
    if (
      item.type === "message" ||
      (typeof item.type === "string" && item.type.endsWith("_call"))
    )
      return true;
    if (item.type === "reasoning") {
      return [item.summary, item.content].some(
        (parts) =>
          Array.isArray(parts) &&
          parts.some((p) => record(p) && nonempty(p.text)),
      );
    }
  }
  if (
    type.startsWith("response.function_call_arguments.") ||
    type.startsWith("response.custom_tool_call_input.")
  )
    return true;
  return (
    /^response\.(output_text|refusal|reasoning_text|reasoning_summary_text|reasoning_summary_part|content_part)\./.test(
      type,
    ) &&
    (nonempty(event.delta) ||
      nonempty(event.text) ||
      nonempty(event.refusal) ||
      (record(part) && (nonempty(part.text) || nonempty(part.refusal))))
  );
}

function apiError(event: WireEvent) {
  if (event.type !== "error" && event.type !== "response.failed") return;
  const source = record(event.response) ? event.response : event;
  const error = record(source.error) ? source.error : source;
  const code = typeof event.code === "string" ? event.code : error.code;
  const message =
    typeof event.message === "string" ? event.message : error.message;
  const limit =
    code === LIMIT_CODE ||
    (!code &&
      typeof message === "string" &&
      /responses websocket connection limit reached/i.test(message));
  return {
    limit,
    missing: code === MISSING_PARENT,
    message:
      typeof message === "string"
        ? message
        : String(code ?? "Responses request failed"),
  };
}

export class Recovery {
  readonly diagnostics: AssistantMessageDiagnostic[] = [];
  readonly state;
  readonly turn;
  private conn?: Connection;
  private owner = false;
  private committed = false;
  private rebuilds = 0;
  private retriedParent = false;
  private reconnected = false;
  remaining: number;
  private readonly options;
  private readonly model;
  private readonly route;
  terminalError?: { event: WireEvent; message: string };

  constructor(
    model: ResponsesModel,
    options: SimpleStreamOptions,
    route: Route,
    session: ReturnType<typeof transportSession>,
  ) {
    this.options = options;
    this.model = model;
    this.route = route;
    this.state = session.channelFor(route.key);
    this.turn = currentTurn(model, options, route.headers);
    this.remaining =
      options.maxRetries === undefined ? Infinity : 1 + options.maxRetries;
  }

  // The first yield commits the response. Returning without yielding hands it to HTTP.
  async *frames(
    body: Record<string, unknown>,
    bytes: number,
  ): AsyncGenerator<WireEvent, void> {
    const { channel, signal, stats, pooled } = this.state;
    if (Date.now() >= channel.pausedUntil) {
      if (pooled && !channel.busy) {
        this.owner = channel.busy = true;
        this.conn = channel.take();
      }
      for (;;) {
        let action;
        try {
          action = yield* this.attempt(body);
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof TransportFailure)) throw error;
          action = this.transportFailure(error, bytes);
        }
        if (action === "done") return;
        this.conn?.socket.terminate();
        this.conn = undefined;
        if (action === "fallback") break;
        if (stats) stats.reconnects++;
      }
    }
    if (stats) stats.fallbacks++;
  }

  private transportFailure(error: TransportFailure, bytes: number) {
    const { channel, stats } = this.state;
    const unsupported = error.policy === "unsupported";
    const canRetry = !this.committed && this.remaining > 0;
    const reconnect =
      canRetry && !this.reconnected && error.policy === "reconnect";
    const fallback = canRetry && !reconnect;
    this.diagnostics.push(
      createAssistantMessageDiagnostic("provider_transport_failure", error, {
        configuredTransport: this.options.transport ?? "auto",
        ...(fallback ? { fallbackTransport: "sse" } : {}),
        eventsEmitted: this.committed,
        phase: this.committed
          ? "after_message_stream_start"
          : "before_message_stream_start",
        requestBytes: bytes,
      }),
    );
    if (stats) stats.failures++;
    if (!canRetry) {
      channel.interrupted(unsupported);
      throw error;
    }
    if (fallback) {
      channel.pause(unsupported);
      return "fallback";
    }
    this.reconnected = true;
    return "retry";
  }

  private async *attempt(
    body: Record<string, unknown>,
  ): AsyncGenerator<WireEvent, "done" | "retry" | "fallback"> {
    const { channel, signal, stats } = this.state;
    const { options, route, turn } = this;
    const state = hasTurnOverride(options)
      ? route.supplied
      : (route.supplied ?? turn?.value);
    if (!this.conn) {
      this.conn = await connect(
        route,
        signal,
        options.websocketConnectTimeoutMs,
      );
      if (stats) stats.created++;
      const headers = this.conn.handshake;
      observeTurn(turn, headers);
      await options.onResponse?.({ status: 101, headers }, this.model);
    } else if (stats) stats.reused++;
    const incremental =
      this.owner && options.transport !== "websocket" && isBody(body);
    const request = incremental ? continuationBody(body, this.conn.last) : body;
    const frame: Record<string, unknown> = {
      ...request,
      type: "response.create",
    };
    if (state)
      frame.client_metadata = {
        [TURN_STATE]: state,
        ...(record(request.client_metadata) ? request.client_metadata : {}),
      };
    const sent = () => {
      this.remaining--;
      if (!stats) return;
      stats.lastInput = isBody(request)
        ? request.input.length
        : typeof request.input === "string"
          ? 1
          : 0;
      if (request.previous_response_id) stats.delta++;
      else stats.full++;
    };

    const held: WireEvent[] = [];
    const completed: WireEvent[] = [];
    for await (const event of exchange(
      this.conn,
      JSON.stringify(frame),
      sent,
      stats,
      signal,
      options.timeoutMs,
    )) {
      if (event.type === "response.metadata") observeTurn(turn, event.headers);
      if (incremental && event.type === "response.output_item.done")
        completed.push(event);
      const error = apiError(event);
      if (error && !this.committed && this.remaining > 0) {
        if (error.limit) {
          if (this.rebuilds++ < MAX_REBUILDS) return "retry";
          channel.pause();
          return "fallback";
        }
        if (error.missing && !this.retriedParent) {
          this.retriedParent = true;
          return "retry";
        }
      }
      if (error) this.terminalError = { event, message: error.message };
      const terminal =
        event.type === "response.completed" ||
        event.type === "response.done" ||
        event.type === "response.incomplete";
      if (!this.committed) {
        if (!error && !terminal && !visible(event)) {
          held.push(event);
          continue;
        }
        this.committed = true;
        yield* held;
        held.length = 0;
      }
      yield event;
      if (error) return "done";
      if (terminal) {
        this.conn.last = incremental
          ? responseContinuation(body, event.response, completed)
          : undefined;
        return "done";
      }
    }
    throw new TransportFailure("WebSocket closed before completion");
  }

  // Pi can still reject a terminal response, e.g. for an unfinished tool call.
  finish(success: boolean) {
    const { channel, signal } = this.state;
    if (this.owner) channel.busy = false;
    const conn = this.conn;
    if (!conn) return;
    if (success && !signal?.aborted) {
      channel.succeeded();
      if (this.owner && conn.socket.readyState === conn.socket.OPEN) {
        channel.save(conn);
        return;
      }
    }
    conn.socket.terminate();
  }
}
