/** Run with `node bench/anchor-recovery.bench.ts <baseline checkout with node_modules>`. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testEnvironment } from "../src/testing/process.testing.ts";

const script = fileURLToPath(import.meta.url);
const current = fileURLToPath(new URL("../", import.meta.url));
const PAIRS = 6;
const TARGET_LINES = 30_000;
const PREFIX_LINES = 100;
const STALE_ANCHORS = 64;
const REPORTED_CANDIDATES = 8;

interface Sample {
  readonly readMs: number;
  readonly editMs: number;
  readonly readAndEditMs: number;
  readonly peakRssKiB: number;
  readonly responseSha256: string;
}

async function measure(root: string, cwd: string): Promise<Sample> {
  const moduleUrl = (file: string) => pathToFileURL(join(root, "src", "pi", file)).href;
  const tools: typeof import("../src/pi/tool-factories.testing.ts") = await import(
    moduleUrl("tool-factories.testing.ts")
  );
  const { callTool }: typeof import("../src/pi/tool-call.testing.ts") = await import(
    moduleUrl("tool-call.testing.ts")
  );
  const { reportOf }: typeof import("../src/pi/report.ts") = await import(moduleUrl("report.ts"));
  const read = tools.makeReadOverride(cwd, tools.DEFAULT_CONFIG);
  const edit = tools.makeEditOverride(cwd, tools.DEFAULT_CONFIG);
  const path = "fixture.txt";
  const file = join(cwd, path);
  const original = "target\n".repeat(TARGET_LINES);
  writeFileSync(file, original);

  const readStart = performance.now();
  const page = await callTool(read, { path, anchors: true, limit: STALE_ANCHORS });
  const readMs = performance.now() - readStart;
  const block = page.content[0];
  assert.ok(block?.type === "text");
  const anchors = Array.from(
    block.text.matchAll(/^(\d+#[0-9A-Z]+)§target$/gm),
    (match) => match[1],
  );
  assert.equal(anchors.length, STALE_ANCHORS);
  const steps = anchors.map((anchor, index) => {
    assert.ok(anchor.startsWith(`${index + 1}#`));
    return { action: "delete", anchor };
  });
  const shifted = "prefix\n".repeat(PREFIX_LINES) + original;
  writeFileSync(file, shifted);

  const editStart = performance.now();
  const result = await callTool(edit, { path, steps });
  const editMs = performance.now() - editStart;
  const peakRssKiB = process.resourceUsage().maxRSS;

  assert.equal(result.isError, true);
  const report = reportOf(result, "edit");
  assert.equal(report?.error, "ANCHOR_MISMATCH");
  assert.equal(report.publication, "NOT_PUBLISHED");
  assert.ok(report.failures?.length);
  assert.equal(report.failures.length + (report.omittedFailures ?? 0), STALE_ANCHORS);
  assert.ok(report.candidateNeighborhoods?.length);
  for (const failure of report.failures) {
    assert.ok(failure.result === "ambiguous");
    assert.equal(failure.omittedCandidates, TARGET_LINES - REPORTED_CANDIDATES);
    assert.deepEqual(
      failure.candidates.map((anchor) => Number(anchor.split("#")[0])),
      Array.from({ length: REPORTED_CANDIDATES }, (_, index) => PREFIX_LINES + index + 1),
    );
  }
  assert.equal(readFileSync(file, "utf8"), shifted);
  return {
    readMs,
    editMs,
    readAndEditMs: readMs + editMs,
    peakRssKiB,
    responseSha256: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
  };
}

function runSample(root: string): Sample {
  const cwd = mkdtempSync(join(tmpdir(), "hashline-anchor-recovery-"));
  try {
    const agentDir = join(cwd, "agent");
    mkdirSync(agentDir);
    const output = execFileSync(process.execPath, [script, "--sample", root, cwd], {
      encoding: "utf8",
      env: testEnvironment(agentDir),
      timeout: 30_000,
    });
    return JSON.parse(output);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function medianAndRange(values: number[]): string {
  const sorted = values.toSorted((a, b) => a - b);
  const midpoint = (sorted.length - 1) / 2;
  const median = (sorted[Math.floor(midpoint)] + sorted[Math.ceil(midpoint)]) / 2;
  return `${median.toFixed(2)} [${sorted[0].toFixed(2)}, ${sorted[sorted.length - 1].toFixed(2)}]`;
}

const [mode, sampleRoot, sampleCwd] = process.argv.slice(2);
if (mode === "--sample" && sampleRoot && sampleCwd) {
  console.log(JSON.stringify(await measure(sampleRoot, sampleCwd)));
} else {
  assert.ok(mode, "Usage: node bench/anchor-recovery.bench.ts <baseline checkout>");
  const roots = { baseline: resolve(mode), current };
  const samples: Record<keyof typeof roots, Omit<Sample, "responseSha256">[]> = {
    baseline: [],
    current: [],
  };
  const rows = [];
  let expectedResponse: string | undefined;
  for (let pair = 1; pair <= PAIRS; pair++) {
    const order =
      pair % 2 ? (["baseline", "current"] as const) : (["current", "baseline"] as const);
    for (const version of order) {
      const { responseSha256, ...metrics } = runSample(roots[version]);
      expectedResponse ??= responseSha256;
      assert.equal(
        responseSha256,
        expectedResponse,
        `${version} pair ${pair} returned a different report`,
      );
      samples[version].push(metrics);
      rows.push({ pair, version, ...metrics });
    }
  }
  console.table(rows);
  console.table(
    Object.entries(samples).map(([version, results]) => ({
      version,
      readMs: medianAndRange(results.map((sample) => sample.readMs)),
      editMs: medianAndRange(results.map((sample) => sample.editMs)),
      readAndEditMs: medianAndRange(results.map((sample) => sample.readAndEditMs)),
      peakRssMiB: medianAndRange(results.map((sample) => sample.peakRssKiB / 1024)),
    })),
  );
  console.log(`Identical edit responses across ${PAIRS * 2} runs (SHA-256 ${expectedResponse}).`);
}
