/**
 * Compare the read tool, grep scans, overwrite freshness, and editable snapshots against a baseline.
 * node bench/file-read.bench.ts <baseline-directory>
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testEnvironment } from "../src/testing/process.testing.ts";

const FILE_MIB = 48;
const MIB = 1024 * 1024;
const SAMPLES = 5;
const MAX_OLD_SPACE_MIB = 192;
const SAMPLE_TIMEOUT_MS = 30_000;
const SCAN_ITERATIONS = 3;
const ROW_BYTES = 128;
const SNAPSHOT_CASES = {
  "snapshot-small": { bytes: 4 * 1024, iterations: 1000 },
  "snapshot-multi": { bytes: 8 * MIB + ROW_BYTES, iterations: 5 },
} as const;
const SCENARIOS = [
  "overwrite-freshness",
  "read-8mib-20",
  "read-64kib-2000",
  "read-48mib-1",
  "grep-text",
  "snapshot-small",
  "snapshot-multi",
] as const;
type Scenario = (typeof SCENARIOS)[number];
const READ_CASES: Partial<
  Record<Scenario, { bytes: number; rowBytes: number; limit: number; iterations: number }>
> = {
  "read-8mib-20": { bytes: 8 * MIB, rowBytes: 32, limit: 20, iterations: 12 },
  "read-64kib-2000": { bytes: 64 * 1024, rowBytes: 32, limit: 2000, iterations: 80 },
  "read-48mib-1": { bytes: 48 * MIB, rowBytes: 128, limit: 1, iterations: 4 },
};
const READ_OUTPUT_BYTES = 128 * 1024;
const READ_WARMUP_ITERATIONS = 3;
type ReadEditableSnapshot = typeof import("../src/pi/file-read.ts").readEditableSnapshot;

async function prepareRead(root: string, cwd: string, limit: number) {
  const tools: typeof import("../src/pi/tool-factories.testing.ts") = await import(
    pathToFileURL(join(root, "src/pi/tool-factories.testing.ts")).href
  );
  const { callTool }: typeof import("../src/pi/tool-call.testing.ts") = await import(
    pathToFileURL(join(root, "src/pi/tool-call.testing.ts")).href
  );
  const read = tools.makeReadOverride(cwd, tools.DEFAULT_CONFIG, () => ({
    ...tools.DEFAULT_OUTPUT_BUDGETS,
    readBytes: READ_OUTPUT_BYTES,
  }));
  return () => callTool(read, { path: "source.txt", anchors: true, limit });
}

async function sample(root: string, scenario: Scenario) {
  const commitUrl = pathToFileURL(join(root, "src/pi/file-commit.ts")).href;
  const scanUrl = pathToFileURL(join(root, "src/pi/text-stream.ts")).href;
  const commit: typeof import("../src/pi/file-commit.ts") & {
    readEditableSnapshot?: ReadEditableSnapshot;
  } = await import(commitUrl);
  const { commitFile, observeFreshness } = commit;
  const snapshotCase =
    scenario === "snapshot-small" || scenario === "snapshot-multi"
      ? SNAPSHOT_CASES[scenario]
      : undefined;
  const readCase = READ_CASES[scenario];
  const fileBytes = readCase?.bytes ?? snapshotCase?.bytes ?? FILE_MIB * MIB;
  const rowBytes = readCase?.rowBytes ?? ROW_BYTES;
  // The baseline exports its snapshot reader from file-commit.
  const readSnapshot: ReadEditableSnapshot | undefined = snapshotCase
    ? (commit.readEditableSnapshot ??
      (await import(pathToFileURL(join(root, "src/pi/file-read.ts")).href)).readEditableSnapshot)
    : undefined;
  const { scanTextFile }: typeof import("../src/pi/text-stream.ts") = await import(scanUrl);

  const directory = await mkdtemp(join(tmpdir(), "hashline-file-read-bench-"));
  const path = join(directory, "source.txt");
  try {
    const prefix = readCase ? "const 中文🙂 = " : "const sample = 'fixture data'; // ";
    const row = prefix + "x".repeat(rowBytes - 1 - Buffer.byteLength(prefix)) + "\n";
    const block = row.repeat(MIB / rowBytes);
    const hash = createHash("sha256");
    const handle = await open(path, "w");
    try {
      for (let offset = 0; offset < fileBytes; offset += MIB) {
        const chunk = block.slice(0, (Math.min(MIB, fileBytes - offset) / rowBytes) * row.length);
        await handle.writeFile(chunk);
        hash.update(chunk);
      }
    } finally {
      await handle.close();
    }
    const expectedRevision = hash.digest("hex");
    const signal = new AbortController().signal;
    const totalLines = fileBytes / rowBytes;
    const iterations =
      readCase?.iterations ??
      snapshotCase?.iterations ??
      (scenario === "overwrite-freshness" ? 1 : SCAN_ITERATIONS);
    const read = readCase && (await prepareRead(root, directory, readCase.limit));
    let readResult: Awaited<ReturnType<NonNullable<typeof read>>> | undefined;
    if (read) {
      for (let i = 0; i < READ_WARMUP_ITERATIONS; i++) await read();
    }
    let snapshot: Awaited<ReturnType<ReadEditableSnapshot>> | undefined;
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    if (read) {
      for (let i = 0; i < iterations; i++) readResult = await read();
    } else if (scenario === "overwrite-freshness") {
      const content = block.repeat(FILE_MIB);
      assert.deepEqual(await commitFile(path, content, { mode: "overwrite" }, signal), {
        publication: "NOT_PUBLISHED",
        publishedRevision: expectedRevision,
        freshness: "unchanged",
      });
      // Older baselines interpret this non-empty phase as a truthy request to settle.
      assert.deepEqual(await observeFreshness(path, expectedRevision, "before-command"), {
        freshness: "unchanged",
      });
    } else if (readSnapshot) {
      for (let i = 0; i < iterations; i++) snapshot = await readSnapshot(path, signal);
    } else {
      for (let i = 0; i < iterations; i++) {
        let observed = 0;
        const stats = await scanTextFile(path, {
          signal,
          decoding: "lossy",
          onChunk(text) {
            let offset = 0;
            while ((offset = text.indexOf("\n", offset)) !== -1) {
              observed++;
              offset++;
            }
          },
        });
        assert.equal(observed, totalLines);
        assert.equal(stats.revision, expectedRevision);
        assert.equal(stats.validUtf8, true);
      }
    }
    const wallMs = performance.now() - start;
    const cpu = process.cpuUsage(cpuStart);
    const peakRssMiB = process.resourceUsage().maxRSS / 1024;
    let readDigest: string | undefined;
    if (readCase) {
      assert.ok(readResult);
      assert.equal(readResult.isError, undefined);
      const payload = readResult.content[0];
      assert.equal(payload.type, "text");
      const [header, ...rows] = payload.text.split("\n");
      assert.equal(header, `source.txt · ${totalLines} lines`);
      assert.equal(rows.length, readCase.limit);
      assert.deepEqual(readResult.structuredContent, {
        text: payload.text,
        nextOffset: readCase.limit + 1,
      });
      readDigest = createHash("sha256").update(JSON.stringify(readResult), "utf8").digest("hex");
    }
    if (snapshotCase) {
      assert.deepEqual(snapshot, {
        text: row.repeat(totalLines),
        baseRevision: expectedRevision,
      });
    }
    console.log(
      JSON.stringify({
        scenario,
        fileBytes,
        peakRssMiB,
        iterations,
        readDigest,
        cpuMs: (cpu.user + cpu.system) / (1000 * iterations),
        wallMs: wallMs / iterations,
      }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const [, , arg, root, mode] = process.argv;
if (arg === "--sample") {
  const scenario = SCENARIOS.find((scenario) => scenario === mode);
  assert(root && scenario);
  await sample(root, scenario);
} else {
  assert(arg && !mode, "Usage: node bench/file-read.bench.ts <baseline-directory> [scenario]");
  const workloads = root === undefined ? SCENARIOS : SCENARIOS.filter((name) => name === root);
  assert(workloads.length, `Unknown scenario: ${root}`);
  const candidate = fileURLToPath(new URL("../", import.meta.url));
  const variants = [
    ["baseline", resolve(arg)],
    ["candidate", candidate],
  ] as const;
  const agentDir = await mkdtemp(join(tmpdir(), "hashline-bench-agent-"));
  try {
    for (const workload of workloads) {
      let readDigest: string | undefined;
      for (let i = 0; i < SAMPLES; i++) {
        const order = i % 2 === 0 ? variants : [...variants].reverse();
        for (const [variant, source] of order) {
          const result = spawnSync(
            process.execPath,
            [
              `--max-old-space-size=${MAX_OLD_SPACE_MIB}`,
              fileURLToPath(import.meta.url),
              "--sample",
              source,
              workload,
            ],
            { env: testEnvironment(agentDir), encoding: "utf8", timeout: SAMPLE_TIMEOUT_MS },
          );
          if (result.error) throw result.error;
          assert.equal(result.status, 0, result.stderr || result.signal || "Sample failed");
          const sampleResult: { readDigest?: string } = JSON.parse(result.stdout);
          if (sampleResult.readDigest !== undefined) {
            readDigest ??= sampleResult.readDigest;
            assert.equal(sampleResult.readDigest, readDigest, workload);
          }
          console.log(JSON.stringify({ variant, sample: i + 1, ...sampleResult }));
        }
      }
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}
