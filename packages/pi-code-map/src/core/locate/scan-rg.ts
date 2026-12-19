import { spawn, spawnSync } from "node:child_process";
import { existsSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { abortError, throwIfAborted } from "../abort.ts";
import { compileGlobs } from "./globs.ts";
import { escapeRegex } from "./query.ts";
import { scanWithNode } from "./scan-node.ts";
import {
  fatalUtf8Decoder,
  MAX_MATCHES_PER_FILE,
  MAX_SCAN_FILE_BYTES,
  type RawMatch,
  type ScanRequest,
  type ScanResult,
  toDisplayPath,
} from "./scan.ts";

/** Characters of ripgrep `match` events kept per scan. */
const MAX_RG_MATCH_CHARS = 32 * 1024 * 1024;

const RG_MATCH_EVENT_PREFIX = '{"type":"match"';
let cachedRgBin: string | null | undefined;

function resolveRgBinary(): string | null {
  if (cachedRgBin !== undefined) return cachedRgBin;
  const candidates = [
    "rg",
    join(homedir(), ".pi", "agent", "bin", process.platform === "win32" ? "rg.exe" : "rg"),
  ];
  for (const bin of candidates) {
    if (bin !== "rg" && !existsSync(bin)) continue;
    try {
      const res = spawnSync(bin, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 3_000,
      });
      if (res.status === 0) {
        cachedRgBin = bin;
        return bin;
      }
    } catch {
      // try next candidate
    }
  }
  cachedRgBin = null;
  return null;
}

/**
 * Run ripgrep and collect its `match` event lines. Once they exceed `MAX_RG_MATCH_CHARS`, stop the process,
 * keep the lines that fit and report `overflowed`.
 */
function collectRgMatchLines(
  rgBin: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ readonly lines: readonly string[]; readonly overflowed: boolean }> {
  return new Promise((resolveOut, rejectOut) => {
    if (signal?.aborted) {
      rejectOut(abortError());
      return;
    }
    const child = spawn(rgBin, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const lines: string[] = [];
    let keptChars = 0;
    let pending = "";
    let err = "";
    let overflowed = false;
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectOut(abortError());
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    // Set UTF-8 encoding on streams so multi-byte characters split across chunks never corrupt into U+FFFD.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled || overflowed) return;
      const parts = (pending + chunk).split("\n");
      pending = parts.pop() ?? "";
      for (const line of parts) {
        // `begin`/`end`/`summary` events carry timings, so counting them would move the cut between runs.
        if (!line.startsWith(RG_MATCH_EVENT_PREFIX)) continue;
        if (keptChars + line.length > MAX_RG_MATCH_CHARS) {
          overflowed = true;
          child.kill();
          return;
        }
        keptChars += line.length;
        lines.push(line);
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (err.length < 16_384) err += chunk;
    });
    child.on("error", (e) => {
      cleanup();
      if (settled) return;
      settled = true;
      rejectOut(e);
    });
    child.on("close", (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      const onlySkippedFiles = code === 2 && err.trim() === "";
      if (code === 0 || code === 1 || onlySkippedFiles || overflowed || lines.length > 0) {
        resolveOut({ lines, overflowed });
      } else {
        rejectOut(new Error(`rg failed (exit ${code}): ${err.trim() || "unknown error"}`));
      }
    });
  });
}

/** Run one ripgrep `--json` scan across all scan terms and return structured matches (supporting lines.bytes too). */
async function scanWithRg(
  rgBin: string,
  { cwd, targetPath, plan: scanPlan, globs, noIgnore, signal }: ScanRequest,
): Promise<ScanResult> {
  throwIfAborted(signal);
  if (scanPlan.literals.length === 0 && scanPlan.regexes.length === 0) {
    return { matches: [], hitCap: false };
  }
  // Ripgrep ignores `--glob` for an explicitly named positional file.
  let targetStat: Stats | undefined;
  try {
    targetStat = statSync(targetPath);
  } catch {
    // Let rg handle stat errors.
  }
  if (targetStat?.isFile() && !compileGlobs(globs).matchesFile(toDisplayPath(cwd, targetPath))) {
    return { matches: [], hitCap: false };
  }
  const useRegex = scanPlan.regexes.length > 0;
  const args = [
    "--json",
    // A user's ripgrep config can narrow the scan silently, and the Node scanner does not read it.
    "--no-config",
    // Silences unreadable files only, so an exit code 2 with empty stderr means nothing else went wrong.
    "--no-messages",
    ...(useRegex ? [] : ["--fixed-strings"]),
    "--ignore-case",
    "--max-count",
    String(MAX_MATCHES_PER_FILE),
    "--max-filesize",
    String(MAX_SCAN_FILE_BYTES),
  ];
  if (noIgnore) {
    args.push("--no-ignore");
  }
  for (const q of scanPlan.literals) {
    args.push("-e", useRegex ? escapeRegex(q) : q);
  }
  for (const rx of scanPlan.regexes) {
    args.push("-e", rx);
  }
  if (globs) {
    for (const g of globs) {
      if (g.trim()) args.push("--glob", g);
    }
  }
  args.push("--", targetPath);

  let scan = await collectRgMatchLines(rgBin, args, cwd, signal);
  if (scan.overflowed) {
    // Parallel ripgrep emits files in a different order on every run; cut the result in path order instead.
    scan = await collectRgMatchLines(rgBin, ["--sort", "path", ...args], cwd, signal);
  }
  let hitCap = scan.overflowed;

  const matches: RawMatch[] = [];
  const perFileCount = new Map<string, number>();
  for (const line of scan.lines) {
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (jsonProp(ev, "type") !== "match") continue;
    const data = jsonProp(ev, "data");
    const rawFile = rgData(jsonProp(data, "path"), (bytes) => bytes.toString("utf8"));
    const lineNum = jsonProp(data, "line_number");
    let rawLineText: string | undefined;
    try {
      // Strictly reject invalid UTF-8 bytes rather than substituting U+FFFD.
      rawLineText = rgData(jsonProp(data, "lines"), (bytes) => fatalUtf8Decoder.decode(bytes));
    } catch {
      continue;
    }
    if (
      typeof rawFile !== "string" ||
      typeof lineNum !== "number" ||
      typeof rawLineText !== "string"
    ) {
      continue;
    }
    const absPath = resolve(cwd, rawFile);
    const nextCount = (perFileCount.get(absPath) ?? 0) + 1;
    perFileCount.set(absPath, nextCount);
    if (nextCount >= MAX_MATCHES_PER_FILE) hitCap = true;
    matches.push({
      absPath,
      relPath: toDisplayPath(cwd, absPath),
      line: lineNum,
      text: rawLineText.replace(/\r?\n$/, ""),
    });
  }
  return { matches, hitCap };
}

/** A property of a parsed JSON value, or undefined when the value is not an object. */
function jsonProp(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** Ripgrep's arbitrary data: UTF-8 `text`, or base64 `bytes` when the data is not valid UTF-8. */
function rgData(value: unknown, decode: (bytes: Buffer) => string): string | undefined {
  const text = jsonProp(value, "text");
  if (typeof text === "string") return text;
  const bytes = jsonProp(value, "bytes");
  return typeof bytes === "string" ? decode(Buffer.from(bytes, "base64")) : undefined;
}

/** Scan with ripgrep, or with Node when no ripgrep binary can be started. */
export async function scanCandidates(
  request: ScanRequest,
): Promise<ScanResult & { readonly usedRipgrep: boolean }> {
  for (let rgBin = resolveRgBinary(); rgBin !== null; rgBin = resolveRgBinary()) {
    try {
      return { ...(await scanWithRg(rgBin, request)), usedRipgrep: true };
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
      // The cached binary is gone: look for another one, and give up when the same one comes back.
      cachedRgBin = undefined;
      if (resolveRgBinary() === rgBin) cachedRgBin = null;
    }
  }
  return { ...(await scanWithNode(request)), usedRipgrep: false };
}
