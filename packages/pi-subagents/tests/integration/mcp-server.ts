import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

const GATE_POLL_INTERVAL_MS = 10;
const [name, logPath, listGatePath, toolName] = process.argv.slice(2);
if (!name || !logPath) throw new Error("Expected server name and log path");

function log(event: string, tool?: string) {
  appendFileSync(logPath, `${JSON.stringify({ event, server: name, pid: process.pid, tool })}\n`);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

log("start");
createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const request: unknown = JSON.parse(line);
    if (!object(request) || !(typeof request.id === "string" || typeof request.id === "number"))
      return;
    let result: unknown;
    switch (request.method) {
      case "initialize":
        if (!object(request.params)) throw new Error("Missing initialize parameters");
        result = {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name, version: "1.0.0" },
        };
        break;
      case "tools/list":
        if (listGatePath) {
          log("tools/list");
          while (!existsSync(listGatePath))
            await setTimeout(GATE_POLL_INTERVAL_MS, undefined, { ref: false });
        }
        result = {
          tools: (toolName ? [toolName] : ["ping", "write"]).map((tool) => ({
            name: tool,
            description: `${name} ${tool}`,
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          })),
        };
        break;
      case "tools/call": {
        if (!object(request.params) || typeof request.params.name !== "string") {
          throw new Error("Missing tool name");
        }
        const tool = request.params.name;
        log("call", tool);
        result = { content: [{ type: "text", text: `${name}/${tool}: server result` }] };
        break;
      }
      case "ping":
        result = {};
        break;
      default:
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unknown method" } })}\n`,
        );
        return;
    }
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
  })
  .on("close", () => log("end"));
