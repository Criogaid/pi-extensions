import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatAnchoredLine } from "../src/core/anchor-format.ts";
import { DEFAULT_HASH_LEN } from "../src/generated/line-hash.ts";
import { readUtf8TextFile, splitLines } from "../src/core/lines.ts";
import { formatOutline, outlineFile } from "../src/core/outline.ts";
import { planSlices, renderPlan } from "../src/core/slice.ts";

interface TokenCounter {
  readonly label: string;
  count(text: string): number;
}

async function loadTokenCounter(): Promise<TokenCounter> {
  const pkgSpec = "ai-tokenizer";
  const encSpec = "ai-tokenizer/encoding/o200k_base";
  const candidates: Array<{ pkg: string; enc: string }> = [{ pkg: pkgSpec, enc: encSpec }];

  const piNpmRoot = join(
    process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    "npm",
    "node_modules",
    "ai-tokenizer",
    "dist",
  );
  for (const ext of ["mjs", "js"]) {
    const idxPath = join(piNpmRoot, `index.${ext}`);
    const encPath = join(piNpmRoot, "encoding", `o200k_base.${ext}`);
    if (existsSync(idxPath) && existsSync(encPath)) {
      candidates.push({ pkg: pathToFileURL(idxPath).href, enc: pathToFileURL(encPath).href });
    }
  }

  for (const cand of candidates) {
    try {
      const tokMod = (await import(cand.pkg)) as {
        Tokenizer?: new (enc: unknown) => { count(s: string): number };
      };
      const encMod = (await import(cand.enc)) as { default?: unknown };
      if (typeof tokMod.Tokenizer === "function") {
        const tok = new tokMod.Tokenizer(encMod.default ?? encMod);
        return { label: "o200k_base BPE tokens", count: (s) => tok.count(s) };
      }
    } catch {
      // try next tokenizer candidate
    }
  }
  return {
    label: "approx chars/4 tokens (install ai-tokenizer for exact o200k_base)",
    count: (s) => Math.ceil(s.length / 4),
  };
}

const benchDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const pkgRoot =
  basename(dirname(benchDir)) === "dist" ? resolve(benchDir, "../..") : resolve(benchDir, "..");
const repoRoot = resolve(pkgRoot, "../..");
const cliTargets = process.argv.slice(2).map((p) => resolve(p));
const defaultTargets = [
  join(repoRoot, "packages/pi-code-map/src/core/outline.ts"),
  join(repoRoot, "packages/pi-code-map/src/core/locate.ts"),
  join(repoRoot, "packages/pi-shell-distill/src/core/shell-distill.ts"),
  join(repoRoot, "packages/pi-shell-distill/src/core/codemode-unwrap.ts"),
  join(repoRoot, "docs/proposals/token-efficiency-proposals.md"),
];
if (cliTargets.length > 0) {
  const missing = cliTargets.filter((f) => !existsSync(f));
  if (missing.length > 0) {
    console.error(`Missing benchmark target(s): ${missing.join(", ")}`);
    process.exit(1);
  }
}
const checkoutTargets = defaultTargets.filter((f) => existsSync(f));
const fallbackTargets = [join(pkgRoot, "README.md")].filter((f) => existsSync(f));
const targets =
  cliTargets.length > 0
    ? cliTargets
    : checkoutTargets.length > 0
      ? checkoutTargets
      : fallbackTargets;
if (targets.length === 0) {
  console.error("No existing benchmark target files found.");
  process.exit(1);
}

function formatPctDelta(value: number, baseline: number): string {
  if (baseline <= 0) return "n/a";
  const pct = ((value - baseline) / baseline) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

const tok = await loadTokenCounter();
const hashLen = DEFAULT_HASH_LEN;
console.log(`REAL FILE BENCHMARK (${tok.label}, hashLen=${hashLen}):\n`);
let totAnchored = 0;
let totPlain = 0;
let totOutline = 0;
let totOutlinePlus2 = 0;

for (const file of targets) {
  const raw = readUtf8TextFile(file, file);
  const lines = splitLines(raw);
  const anchoredText = lines.map((l, i) => formatAnchoredLine(i + 1, l, hashLen)).join("\n");
  const plainText = lines.map((l) => (l.includes("\r") ? l.replace(/\r/g, "␍") : l)).join("\n");

  const t0 = performance.now();
  const out = await outlineFile(file, { source: raw });
  const ms = (performance.now() - t0).toFixed(1);
  const outText = formatOutline(out);

  // Simulate realistic 2-step workflow: outline + read_slice of 2 target symbols (anchored for edit)
  const sampleSyms = out.entries
    .filter((e) => e.endLine - e.startLine >= 4 && e.endLine - e.startLine <= 120)
    .slice(0, 2)
    .map((e) => e.qualifiedName);
  const sliceRes =
    sampleSyms.length > 0
      ? renderPlan(
          await planSlices(file, { source: raw, symbols: sampleSyms, anchors: true, hashLen }),
          Infinity,
          Infinity,
        )
      : { text: "" };

  const tokAnchored = tok.count(anchoredText);
  const tokPlain = tok.count(plainText);
  const tokOutline = tok.count(outText);
  const tokWorkflow = tokOutline + tok.count(sliceRes.text);

  totAnchored += tokAnchored;
  totPlain += tokPlain;
  totOutline += tokOutline;
  totOutlinePlus2 += tokWorkflow;

  const symLabel = `outline + ${sampleSyms.length} sym${sampleSyms.length === 1 ? "" : "s"}`;
  const shortName = file.replace(/\\/g, "/").split("/").slice(-2).join("/");
  console.log(
    `${shortName.padEnd(40)} (${String(lines.length).padStart(4)}L, ${String(out.entries.length).padStart(3)} sym, ${ms.padStart(5)}ms)\n` +
      `  full(anchors:true) = ${String(tokAnchored).padStart(6)} tok | full(anchors:false) = ${String(tokPlain).padStart(6)} tok (${formatPctDelta(tokPlain, tokAnchored)})\n` +
      `  outline only       = ${String(tokOutline).padStart(6)} tok (${formatPctDelta(tokOutline, tokAnchored)}) | ${symLabel} = ${String(tokWorkflow).padStart(6)} tok (${formatPctDelta(tokWorkflow, tokAnchored)})`,
  );
}

console.log(`\nAGGREGATE ACROSS ${targets.length} FILES:`);
console.log(`  full(anchors:true) : ${totAnchored} tok`);
console.log(`  full(anchors:false): ${totPlain} tok (${formatPctDelta(totPlain, totAnchored)})`);
console.log(
  `  outline only       : ${totOutline} tok (${formatPctDelta(totOutline, totAnchored)})`,
);
console.log(
  `  outline + up to 2 symbols: ${totOutlinePlus2} tok (${formatPctDelta(totOutlinePlus2, totAnchored)})`,
);
