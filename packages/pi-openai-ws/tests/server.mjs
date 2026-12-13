import http from "node:http";
import { WebSocketServer } from "ws";
export function events(i, tool = false) {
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
    usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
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
export async function gateway(t) {
  const log = {
    requests: [],
    frames: [],
    posts: [],
    reject: false,
    tool: false,
  };
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    log.posts.push({
      path: req.url,
      body: JSON.parse(data),
      turnState: req.headers["x-codex-turn-state"],
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (log.posts.at(-1).body.input.at(-1)?.type === "compaction_trigger") {
      const item = { type: "compaction", encrypted_content: "opaque" };
      res.end(
        [
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: "resp_compact",
              status: "completed",
              output: [item],
            },
          },
        ]
          .map((e) => "data: " + JSON.stringify(e) + "\n\n")
          .join(""),
      );
      return;
    }
    res.end(
      events(99)
        .map((e) => "data: " + JSON.stringify(e) + "\n\n")
        .join(""),
    );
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
    log.requests.push({
      path: req.url,
      auth: req.headers.authorization,
      account: req.headers["chatgpt-account-id"],
    });
    if (log.reject) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
      );
      return;
    }
    log.previousBytes = socket.bytesRead;
    sockets.handleUpgrade(req, socket, head, (ws) =>
      ws.on("message", (buf) => {
        if (log.metadata)
          ws.send(
            JSON.stringify({
              type: "response.metadata",
              headers: { "X-Codex-Turn-State": log.metadata },
            }),
          );
        log.written =
          req.socket.bytesRead - (log.previousBytes ?? req.socket.bytesRead);
        log.previousBytes = req.socket.bytesRead;
        log.compression = ws.extensions;
        log.frames.push(JSON.parse(buf));
        if (log.expire && log.frames.at(-1).previous_response_id) {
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
          for (const event of events(log.frames.length).slice(0, 4))
            ws.send(JSON.stringify(event));
          ws.close(1011, "stream interrupted");
          return;
        }
        for (const event of events(
          log.frames.length,
          log.frames.length === log.toolFrame,
        ))
          ws.send(JSON.stringify(event));
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const ws of sockets.clients) ws.terminate();
    server.closeAllConnections();
    server.close();
  });
  log.url = "http://127.0.0.1:" + server.address().port + "/v1";
  return log;
}
