import { once, on } from "node:events";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import WebSocket from "ws";
import type { Continuation } from "./continuation.ts";
import { record, type Route } from "./request.ts";
import type { Stats } from "./session.ts";

const CONNECT_MS = 15_000;
const UNSUPPORTED = new Set([400, 404, 405, 426, 501]);
const TOO_BIG = 1009;
const COMPRESSION_LEVEL = 4;

export class TransportFailure extends Error {
  readonly policy: "reconnect" | "fallback" | "unsupported";
  constructor(
    message: string,
    policy: TransportFailure["policy"] = "reconnect",
    cause?: unknown,
  ) {
    super(message, { cause });
    this.policy = policy;
  }
}

export interface Connection {
  readonly socket: WebSocket;
  readonly opened: number;
  readonly wire: Socket;
  readonly handshake: Record<string, string>;
  last?: Continuation;
}

export async function connect(
  route: Route,
  signal?: AbortSignal,
  timeout = CONNECT_MS,
): Promise<Connection> {
  signal?.throwIfAborted();
  const Agent = route.ws.startsWith("wss:") ? HttpsAgent : HttpAgent;
  const socket = new WebSocket(route.ws, {
    headers: Object.fromEntries(route.headers),
    agent: route.proxyEnv ? new Agent({ proxyEnv: route.proxyEnv }) : undefined,
    perMessageDeflate: { zlibDeflateOptions: { level: COMPRESSION_LEVEL } },
  });
  // Idle socket errors are followed by close. Active readers handle errors via events.on/once.
  socket.on("error", () => {});
  let upgrade: Connection | undefined;
  socket.once("upgrade", (response) => {
    const handshake: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers)) {
      if (value !== undefined)
        handshake[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    upgrade = { socket, wire: response.socket, handshake, opened: Date.now() };
  });
  let rejection: number | undefined;
  socket.once("unexpected-response", (_request, response) => {
    rejection = response.statusCode;
    socket.terminate();
  });
  const deadline = timeout ? AbortSignal.timeout(timeout) : undefined;
  const opening =
    deadline && signal
      ? AbortSignal.any([signal, deadline])
      : (deadline ?? signal);
  try {
    await once(socket, "open", { signal: opening });
    if (!upgrade) throw new Error("Missing WebSocket upgrade");
    return upgrade;
  } catch (cause) {
    socket.terminate();
    signal?.throwIfAborted();
    if (rejection)
      throw new TransportFailure(
        `WebSocket handshake rejected with HTTP ${rejection}`,
        UNSUPPORTED.has(rejection) ? "unsupported" : "fallback",
        cause,
      );
    if (deadline?.aborted)
      throw new TransportFailure(
        `WebSocket connect timeout after ${timeout}ms`,
        "fallback",
        cause,
      );
    throw new TransportFailure(
      "WebSocket handshake failed",
      "reconnect",
      cause,
    );
  }
}

export type WireEvent = Record<string, unknown> & { type: string };
function typedEvent(value: unknown): value is WireEvent {
  return record(value) && typeof value.type === "string";
}

function parse(data: unknown) {
  if (!Buffer.isBuffer(data)) throw new Error("Expected a WebSocket buffer");
  const event: unknown = JSON.parse(data.toString());
  if (!typedEvent(event)) throw new Error("Expected a typed Responses event");
  return event;
}

export async function* exchange(
  conn: Connection,
  data: string,
  sent: () => void,
  stats?: Stats,
  signal?: AbortSignal,
  idleMs?: number,
) {
  const { socket, wire } = conn;
  signal?.throwIfAborted();
  if (socket.readyState !== WebSocket.OPEN)
    throw new TransportFailure("WebSocket closed before send");
  let failure: TransportFailure | undefined;
  const closed = (code: number, reason: Buffer) => {
    failure ??= new TransportFailure(
      `WebSocket closed ${code} ${reason}`.trim(),
      code === TOO_BIG ? "unsupported" : "reconnect",
    );
  };
  socket.once("close", closed);
  const messages = on(socket, "message", { signal, close: ["close"] });
  let timer: NodeJS.Timeout | undefined;
  try {
    const before = wire.bytesWritten;
    sent();
    socket.send(data, (error) => {
      if (error) {
        failure = new TransportFailure(error.message, "reconnect", error);
        socket.terminate();
      } else if (stats) {
        const writtenBytes = wire.bytesWritten - before;
        const payloadBytes = Buffer.byteLength(data);
        stats.lastUpload = {
          writtenBytes,
          payloadBytes,
          compressed: socket.extensions.includes("permessage-deflate"),
        };
        stats.totalPayloadBytes += payloadBytes;
        stats.totalWrittenBytes += writtenBytes;
      }
    });
    for (;;) {
      if (idleMs)
        timer = setTimeout(() => {
          failure = new TransportFailure(
            `WebSocket idle timeout after ${idleMs}ms`,
          );
          socket.terminate();
        }, idleMs);
      const next = await messages.next().catch((cause: unknown) => {
        signal?.throwIfAborted();
        throw (
          failure ??
          new TransportFailure(
            cause instanceof Error ? cause.message : "WebSocket error",
            "reconnect",
            cause,
          )
        );
      });
      clearTimeout(timer);
      signal?.throwIfAborted();
      if (next.done)
        throw (
          failure ?? new TransportFailure("WebSocket closed before completion")
        );
      yield parse(next.value[0]);
    }
  } finally {
    clearTimeout(timer);
    socket.off("close", closed);
    await messages.return?.();
  }
}
