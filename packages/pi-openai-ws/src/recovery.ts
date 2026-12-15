import {
  createAssistantMessageDiagnostic,
  type AssistantMessageDiagnostic,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { continuationBody } from "./continuation.ts";
import {
  hasTurnOverride,
  record,
  TURN_STATE,
  type Body,
  type ResponsesModel,
  type Route,
} from "./request.ts";
import { channelFor, currentTurn, observeTurn } from "./session.ts";
import {
  connect,
  exchange,
  TransportFailure,
  type WireEvent,
  type Connection,
} from "./socket.ts";

const LIMIT_CODE = "websocket_connection_limit_reached";
const MISSING_PARENT = "previous_response_not_found";

function apiError(event: WireEvent) {
  if (event.type !== "error" && event.type !== "response.failed") return;
  const source = record(event.response) ? event.response : event;
  const error = record(source.error) ? source.error : source;
  const code = typeof event.code === "string" ? event.code : error.code;
  const message =
    typeof event.message === "string" ? event.message : error.message;
  const limit = code === LIMIT_CODE;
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
  private retriedLimit = false;
  private retriedParent = false;
  remaining: number;
  private readonly options;
  private readonly model;
  private readonly route;
  terminalError?: { event: WireEvent; message: string };

  constructor(
    model: ResponsesModel,
    options: SimpleStreamOptions,
    route: Route,
  ) {
    this.options = options;
    this.model = model;
    this.route = route;
    this.state = channelFor(route, options);
    this.turn = currentTurn(model, options);
    this.remaining =
      options.maxRetries === undefined ? Infinity : 1 + options.maxRetries;
  }

  // The first yield commits the response. Returning without yielding hands it to HTTP.
  async *frames(body: Body, bytes: number): AsyncGenerator<WireEvent, void> {
    const { channel, signal, stats, pooled } = this.state;
    if (!channel.fallback) {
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
      }
    }
    if (stats) stats.fallbacks++;
  }

  private transportFailure(error: TransportFailure, bytes: number) {
    const { channel, stats } = this.state;
    const fallback = !this.committed && this.remaining > 0;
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
    channel.fallback = true;
    if (!fallback) throw error;
    return "fallback";
  }

  private async *attempt(
    body: Body,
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
    const incremental = this.owner && options.transport !== "websocket";
    const request = incremental ? continuationBody(body, this.conn.last) : body;
    const frame: Body = { type: "response.create", ...request };
    if (state)
      frame.client_metadata = {
        [TURN_STATE]: state,
        ...(record(request.client_metadata) ? request.client_metadata : {}),
      };
    const sent = () => {
      this.remaining--;
      if (!stats) return;
      stats.lastInput = request.input.length;
      if (request.previous_response_id) stats.delta++;
      else stats.full++;
    };

    for await (const event of exchange(
      this.conn,
      JSON.stringify(frame),
      sent,
      stats,
      signal,
      options.timeoutMs,
    )) {
      if (event.type === "response.metadata") observeTurn(turn, event.headers);
      const error = apiError(event);
      if (error && !this.committed && this.remaining > 0) {
        if (error.limit) {
          if (!this.retriedLimit) {
            this.retriedLimit = true;
            return "retry";
          }
          channel.fallback = true;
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
      this.committed = true;
      yield event;
      if (error) return "done";
      if (terminal) {
        const response = event.response;
        this.conn.last =
          incremental &&
          record(response) &&
          typeof response.id === "string" &&
          response.id &&
          Array.isArray(response.output) &&
          response.output.length
            ? { id: response.id, body, output: response.output }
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
      if (this.owner && conn.socket.readyState === conn.socket.OPEN) {
        channel.save(conn);
        return;
      }
    }
    conn.socket.terminate();
  }
}
