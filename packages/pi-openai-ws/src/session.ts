import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
  digest,
  hasTurnOverride,
  record,
  TURN_STATE,
  type ResponsesModel,
  type Route,
} from "./request.ts";
import type { Connection } from "./socket.ts";

const IDLE_MS = 5 * 60_000;
const MAX_AGE_MS = 45 * 60_000;
const INITIAL_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 5 * 60_000;
const FAILURE_THRESHOLD = 3;

export interface Turn {
  owner?: string;
  value?: string;
}
const turns = new Map<string, Turn>();
export function startTurn(id: string) {
  turns.set(id, {});
}
export function endTurn(id: string) {
  turns.delete(id);
}

export function currentTurn(
  model: ResponsesModel,
  options: SimpleStreamOptions,
) {
  const id = options.sessionId;
  if (!id || options.disableContinuation || !options.apiKey) return;
  const turn = turns.get(id);
  if (!turn) return;
  const owner = digest([model.baseUrl, model.id, options.apiKey]);
  if (owner === turn.owner) return turn;
  // A late reply must not populate the new model's slot.
  const next: Turn = { owner };
  turns.set(id, next);
  return next;
}

export function withTurnState(
  model: ResponsesModel,
  options: SimpleStreamOptions,
) {
  const value = currentTurn(model, options)?.value;
  if (!value || hasTurnOverride(options)) return options;
  return { ...options, headers: { ...options.headers, [TURN_STATE]: value } };
}

export function observeTurn(turn: Turn | undefined, headers: unknown) {
  if (!turn || turn.value || !record(headers)) return;
  for (const [key, value] of Object.entries(headers)) {
    if (
      key.toLowerCase() === TURN_STATE &&
      typeof value === "string" &&
      /^[\x20-\x7e]+$/.test(value)
    ) {
      turn.value = value;
      return;
    }
  }
}

export class Stats {
  created = 0;
  reused = 0;
  reconnects = 0;
  full = 0;
  delta = 0;
  failures = 0;
  fallbacks = 0;
  lastInput = 0;
  lastUpload?: {
    payloadBytes: number;
    writtenBytes: number;
    compressed: boolean;
  };
  totalPayloadBytes = 0;
  totalWrittenBytes = 0;
}

class Channel {
  busy = false;
  idle?: Connection;
  timer?: NodeJS.Timeout;
  pausedUntil = 0;
  delay = INITIAL_PAUSE_MS;
  interruptions = 0;

  pause(longest = false) {
    const duration = longest ? MAX_PAUSE_MS : this.delay;
    this.pausedUntil = Date.now() + duration;
    this.delay = Math.min(MAX_PAUSE_MS, duration * 2);
    this.interruptions = 0;
    this.discard();
  }

  interrupted(longest: boolean) {
    if (longest || ++this.interruptions >= FAILURE_THRESHOLD)
      this.pause(longest);
  }

  succeeded() {
    this.pausedUntil = 0;
    this.delay = INITIAL_PAUSE_MS;
    this.interruptions = 0;
  }

  discard() {
    clearTimeout(this.timer);
    this.idle?.socket.terminate();
    this.idle = undefined;
  }

  take() {
    const conn = this.idle;
    if (!conn) return;
    if (
      conn.socket.readyState !== conn.socket.OPEN ||
      Date.now() - conn.opened >= MAX_AGE_MS
    ) {
      this.discard();
      return;
    }
    clearTimeout(this.timer);
    this.idle = undefined;
    return conn;
  }

  save(conn: Connection) {
    this.idle = conn;
    this.timer = setTimeout(() => this.discard(), IDLE_MS).unref();
  }
}

class Session {
  readonly shutdown = new AbortController();
  readonly channels = new Map<string, Channel>();
  readonly stats = new Stats();
  latest?: Channel;
}
const sessions = new Map<string, Session>();

export function channelFor(route: Route, options: SimpleStreamOptions) {
  if (!route.id || options.disableContinuation) {
    const channel = new Channel();
    // Warm the conversation's current transport without sharing its mutable state.
    if (route.id) {
      const conversation = sessions.get(route.id)?.channels.get(route.key);
      if (conversation) channel.pausedUntil = conversation.pausedUntil;
    }
    return { channel, signal: options.signal, pooled: false };
  }
  const session = sessions.get(route.id) ?? new Session();
  sessions.set(route.id, session);
  const channel = session.channels.get(route.key) ?? new Channel();
  session.channels.set(route.key, channel);
  session.latest = channel;
  const signal = options.signal
    ? AbortSignal.any([options.signal, session.shutdown.signal])
    : session.shutdown.signal;
  return { channel, signal, pooled: true, stats: session.stats };
}

export function sessionStats(id: string) {
  const session = sessions.get(id);
  if (!session) return;
  const seconds = Math.max(
    0,
    Math.ceil(((session.latest?.pausedUntil ?? 0) - Date.now()) / 1000),
  );
  return { stats: session.stats, seconds };
}

export function clearSession(id: string) {
  endTurn(id);
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.shutdown.abort();
  for (const channel of session.channels.values()) channel.discard();
}
