/**
 * Paired collapsed renderResult latency, after diff generation and before terminal wrapping.
 *
 *   node --expose-gc bench/diff-render.bench.ts <installed-baseline-worktree> [pairs]
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const [, , baseline, reps = "5"] = process.argv;
const pairs = Number(reps);
assert.ok(baseline && Number.isInteger(pairs) && pairs >= 5);
assert.ok(global.gc, "Run with --expose-gc");
const gc = global.gc;
const agentDir = await mkdtemp(join(tmpdir(), "hashline-render-bench-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
try {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  const { theme } = await import(
    "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
  );
  const base: typeof import("../src/pi/render/cards.ts") = await import(
    pathToFileURL(resolve(baseline, "src/pi/render.ts")).href
  );
  const current = await import("../src/pi/render/cards.ts");
  const { generateMutationDetails } = await import("../src/pi/mutation-result.ts");
  initTheme("dark");

  const normalSource = (word: string) =>
    Array.from({ length: 30 }, (_, i) => `record ${i}\nmode=${word} source=config\n`).join("");
  const scenarios = [
    {
      name: "long-pair",
      calls: 1,
      details: generateMutationDetails(
        `${"alpha ".repeat(5_000)}\n`,
        `${"bravo ".repeat(5_000)}\n`,
        [],
      ),
    },
    {
      name: "asymmetric-pair",
      calls: 1,
      details: generateMutationDetails("a ".repeat(1_000), "b ".repeat(5_000), []),
    },
    {
      name: "normal",
      calls: 1_000,
      details: generateMutationDetails(normalSource("active"), normalSource("fallback"), []),
    },
  ];
  const implementations = {
    base: base.diffCardRenderers("edit", "Editing…", () => ""),
    current: current.diffCardRenderers("edit", "Editing…", () => ""),
  };
  const context = {
    args: {},
    state: {},
    cwd: process.cwd(),
    isError: false,
    keyHint: (key: string) => `<${key}>`,
  };
  const opts = { expanded: false, isPartial: false };
  console.log(JSON.stringify({ node: process.version, baseline: resolve(baseline), pairs }));
  for (const { name, calls, details } of scenarios) {
    const result = { content: [], details };
    const samples = { base: [] as number[], current: [] as number[] };
    for (let pair = -1; pair < pairs; pair++) {
      const order =
        pair % 2 === 0 ? (["base", "current"] as const) : (["current", "base"] as const);
      const ms = { base: 0, current: 0 };
      const warmupOutput = new Map<keyof typeof implementations, string>();
      for (const version of order) {
        const { renderResult } = implementations[version];
        gc();
        const start = performance.now();
        for (let i = 0; i < calls; i++) renderResult(result, opts, theme, context);
        ms[version] = (performance.now() - start) / calls;
        if (pair < 0) {
          const rendered = renderResult(result, opts, theme, context).render(100).join("\n");
          warmupOutput.set(
            version,
            name === "normal" ? rendered : stripVTControlCharacters(rendered),
          );
        } else {
          samples[version].push(ms[version]);
        }
      }
      if (pair < 0) {
        assert.ok(
          warmupOutput.get("base") === warmupOutput.get("current"),
          `${name} output differs`,
        );
      } else {
        console.log(JSON.stringify({ name, pair: pair + 1, order, ms }));
      }
    }
    const summary = (values: number[]) => {
      const sorted = values.toSorted((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      const median = (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
      return { median, min: sorted[0], max: sorted.at(-1) };
    };
    console.log(
      JSON.stringify({
        name,
        ms: { base: summary(samples.base), current: summary(samples.current) },
      }),
    );
  }
} finally {
  await rm(agentDir, { recursive: true, force: true });
}
