/** Compare complete grep calls with `node bench/grep-candidates.bench.ts <baseline checkout>`. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const baseline = process.argv[2];
assert.ok(baseline, "Expected a baseline checkout with node_modules");
const current = fileURLToPath(new URL("../", import.meta.url));
const pairs = 7;
const cwd = await mkdtemp(join(tmpdir(), "hashline-grep-candidates-"));
process.env.PI_CODING_AGENT_DIR = cwd;

async function load(root: string) {
  const url = (file: string) => pathToFileURL(resolve(root, "src/pi", file)).href;
  const { makeGrepOverride, DEFAULT_CONFIG }: typeof import("../src/pi/tool-factories.testing.ts") =
    await import(url("tool-factories.testing.ts"));
  const { callTool }: typeof import("../src/pi/tool-call.testing.ts") = await import(
    url("tool-call.testing.ts")
  );
  const tool = makeGrepOverride(cwd, DEFAULT_CONFIG);
  return () =>
    callTool(tool, {
      path: "events.log",
      pattern: "hit",
      literal: true,
      ignoreCase: false,
      anchors: true,
      limit: 1,
    });
}

try {
  const calls = { baseline: await load(baseline), current: await load(current) };
  for (const [name, data] of [
    ["dense", "hit\n".repeat(1_000_000)],
    ["sparse", "INFO completed request id=1234\n".repeat(256 * 1024) + "hit\n"],
  ]) {
    await writeFile(join(cwd, "events.log"), data);
    const expected = await calls.baseline();
    assert.ok(!expected.isError && expected.content[0]?.type === "text");
    assert.match(expected.content[0].text, /§hit$/);
    assert.deepEqual(await calls.current(), expected);
    const samples = { baseline: [] as number[], current: [] as number[] };
    for (let pair = 0; pair < pairs; pair++) {
      const order =
        pair % 2 ? (["current", "baseline"] as const) : (["baseline", "current"] as const);
      for (const key of order) {
        const start = performance.now();
        const result = await calls[key]();
        samples[key].push(performance.now() - start);
        assert.deepEqual(result, expected);
      }
    }
    for (const [version, ms] of Object.entries(samples)) {
      console.log(
        JSON.stringify({
          name,
          version,
          ms,
          medianMs: ms.toSorted((a, b) => a - b)[Math.floor(pairs / 2)],
        }),
      );
    }
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}
