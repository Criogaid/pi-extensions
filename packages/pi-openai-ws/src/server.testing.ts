import http from "node:http";
import { promisify } from "node:util";
import type { TestContext } from "node:test";
import type { AddressInfo, Socket } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

// The gateway records raw wire JSON, including deliberately malformed fixtures.
export type WireObject = Record<string, any>;
export interface WireFrame extends WireObject {
  input: WireObject[];
  tools?: WireObject[];
}
export interface GatewayLog {
  openConnections(): Promise<number>;
  requests: {
    path: string | undefined;
    auth: string | undefined;
    account: string | string[] | undefined;
  }[];
  frames: WireFrame[];
  posts: { path: string | undefined; body: WireFrame; turnState: string | string[] | undefined }[];
  reject: boolean | number;
  tool: boolean;
  url: string;
  headers?: http.IncomingHttpHeaders;
  turnState?: string;
  handshakeTurnState?: string | string[];
  features?: string | string[];
  metadata?: string;
  previousBytes?: number;
  written?: number;
  compression?: string;
  expire?: boolean;
  earlyError?: boolean;
  interrupt?: boolean;
  toolFrame?: number;
  toolInputTokens?: number;
  onFrame?: (ws: WebSocket, frame: WireFrame) => unknown;
  onPost?: (res: http.ServerResponse) => unknown;
  onUpgrade?: (socket: Socket) => unknown;
}

export const connectionLimit = {
  code: "websocket_connection_limit_reached",
  message:
    "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.",
};

export function events(i: number, tool = false, inputTokens = 3) {
  const item = tool
    ? {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"id":42}',
        status: "completed",
      }
    : {
        type: "message",
        id: "msg_" + i,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "测试成功", annotations: [] }],
      };
  const response = {
    id: "resp_" + i,
    model: "gpt-6.3-astra",
    object: "response",
    usage: {
      input_tokens: inputTokens,
      output_tokens: 1,
      total_tokens: inputTokens + 1,
    },
  };
  return [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, content: [], arguments: "", status: "in_progress" },
    },
    ...(tool
      ? [
          {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: item.id,
            delta: item.arguments,
          },
        ]
      : [
          {
            type: "response.content_part.added",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            delta: "测试成功",
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { ...response, status: "completed", output: [item] },
    },
  ];
}
export async function gateway(t: TestContext) {
  const item = { type: "compaction", encrypted_content: "opaque" };
  const compact = [
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { id: "resp_compact", status: "completed", output: [item] },
    },
  ];
  const log: GatewayLog = {
    requests: [],
    frames: [],
    posts: [],
    reject: false,
    tool: false,
    url: "",
    openConnections: () => promisify(server.getConnections).call(server),
  };
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    log.posts.push({
      path: req.url,
      body: JSON.parse(data),
      turnState: req.headers["x-codex-turn-state"],
    });
    if (log.onPost?.(res)) return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const response =
      log.posts.at(-1)!.body.input.at(-1)?.type === "compaction_trigger" ? compact : events(99);
    res.end(response.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""));
  });
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: true,
  });
  sockets.on("headers", (headers) => {
    if (log.turnState) headers.push("X-Codex-Turn-State: " + log.turnState);
    headers.push("x-models-etag: test-etag");
  });
  server.on("upgrade", (req, socket, head) => {
    log.handshakeTurnState = req.headers["x-codex-turn-state"];
    log.features = req.headers["x-codex-beta-features"];
    log.requests.push({
      path: req.url,
      auth: req.headers.authorization,
      account: req.headers["chatgpt-account-id"],
    });
    log.headers = req.headers;
    if (log.onUpgrade?.(socket as Socket)) return;
    if (log.reject) {
      socket.end(
        `HTTP/1.1 ${log.reject === true ? 503 : log.reject} Rejected\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    log.previousBytes = req.socket.bytesRead;
    sockets.handleUpgrade(req, socket, head, (ws) =>
      ws.on("message", (buf) => {
        if (log.metadata)
          ws.send(
            JSON.stringify({
              type: "response.metadata",
              headers: { "X-Codex-Turn-State": log.metadata },
            }),
          );
        log.written = req.socket.bytesRead - (log.previousBytes ?? req.socket.bytesRead);
        log.previousBytes = req.socket.bytesRead;
        log.compression = ws.extensions;
        const frame: WireFrame = JSON.parse(buf.toString());
        log.frames.push(frame);
        if (log.onFrame?.(ws, frame)) return;
        if (log.expire && log.frames.at(-1)!.previous_response_id) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: {
                code: "previous_response_not_found",
                message: "missing parent",
              },
            }),
          );
          return;
        }
        if (log.earlyError) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: {
                code: "invalid_request_error",
                message: "fixture rejected",
              },
            }),
          );
          ws.close(1009);
          return;
        }
        if (log.interrupt) {
          for (const event of events(log.frames.length).slice(0, 4)) ws.send(JSON.stringify(event));
          ws.close(1011, "stream interrupted");
          return;
        }
        const tool = log.frames.length === log.toolFrame;
        const response =
          log.frames.at(-1)!.input.at(-1)?.type === "compaction_trigger"
            ? compact
            : events(log.frames.length, tool, tool ? log.toolInputTokens : undefined);
        for (const event of response) ws.send(JSON.stringify(event));
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const ws of sockets.clients) ws.terminate();
    server.closeAllConnections();
    server.close();
  });
  log.url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1";
  return log;
}
