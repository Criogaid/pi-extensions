import test, { type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import { gateway } from "./server.testing.ts";
import { setup } from "./setup.testing.ts";
import { createServer } from "node:http";
import { once } from "node:events";

function setProxy(t: TestContext, key: string, value: string) {
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = value;
}

test("WS honors the HTTP proxy and switches back on a NO_PROXY match", async (t) => {
  const { g, call } = await setup(t);
  const proxy = await gateway(t);
  setProxy(t, "http_proxy", new URL(proxy.url).origin);
  setProxy(t, "no_proxy", "");
  await call();
  assert.equal(g.requests.length, 0);
  assert.equal(proxy.requests.length, 1);
  assert.equal(proxy.requests[0].path, g.url + "/responses");
  process.env.no_proxy = "127.0.0.1";
  await call();
  assert.equal(g.requests.length, 1);
  assert.equal(proxy.requests.length, 1);
});

for (const key of ["https_proxy", "http_proxy"])
  test(`WSS uses ${key} for a CONNECT tunnel`, async (t) => {
    const { model, request } = await setup(t);
    const proxy = createServer();
    const targets: (string | undefined)[] = [];
    proxy.on("connect", (req, socket) => {
      targets.push(req.url);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    t.after(() => proxy.close());
    if (key === "http_proxy") setProxy(t, "https_proxy", "");
    setProxy(t, key, "http://127.0.0.1:" + (proxy.address() as AddressInfo).port);
    setProxy(t, "no_proxy", "");
    model.baseUrl = "https://127.0.0.1:1/v1";
    const result = await request({
      fetch: async () => new Response("unavailable", { status: 503 }),
    });
    assert.equal(result.stopReason, "error");
    assert.equal(targets[0], "127.0.0.1:1");
  });
