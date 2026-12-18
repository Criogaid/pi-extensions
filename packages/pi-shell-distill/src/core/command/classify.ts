import { gitSubcommandArgs } from "./git.ts";
import type { CommandSegment } from "./segments.ts";

const FILE_INSPECT_EXES = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "sed",
  "awk",
  "nl",
  "wc",
  "ls",
  "dir",
  "echo",
  "printf",
  "type",
  "get-content",
  "gc",
  "select-object",
  "select",
]);
const DIRECT_TEST_EXES = new Set(["pytest", "vitest", "jest", "ctest", "unittest"]);
const DIRECT_COMPILER_EXES = new Set([
  "make",
  "gmake",
  "cmake",
  "ninja",
  "gcc",
  "g++",
  "clang",
  "clang++",
  "rustc",
  "tsc",
  "msbuild",
  "javac",
  "mvn",
  "gradle",
  "swiftc",
  "mypy",
  "pyright",
  "eslint",
  "flake8",
  "ruff",
]);

/** Navigation / environment-only commands that do not emit tool output of their own. */
const NAV_EXES = new Set(["cd", "pushd", "popd", "export", "set", "unset", "set-location", "sl"]);

/** Return `go` arguments starting at its subcommand, skipping leading global options like `go -C dir ...`. */
function goSubcommandArgs(args: readonly string[]): readonly string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "-C") {
      i += 2;
      continue;
    }
    if (a.startsWith("-C=")) {
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  return args.slice(i);
}

export function isGoTestJsonCommand(segments: readonly CommandSegment[]): boolean {
  return segments.some((s) => {
    if (s.exe === "test2json") return true;
    if (s.exe !== "go") return false;
    const sub = goSubcommandArgs(s.args);
    if (sub[0]?.toLowerCase() === "tool" && sub[1]?.toLowerCase() === "test2json") return true;
    if (sub[0]?.toLowerCase() === "test" && sub.some((a) => a === "-json" || a === "--json"))
      return true;
    return false;
  });
}

function firstNonFlagArg(args: readonly string[]): string {
  for (const a of args) {
    if (!a.startsWith("-")) return a.toLowerCase();
  }
  return "";
}

export function isTestSegment(seg: CommandSegment): boolean {
  if (DIRECT_TEST_EXES.has(seg.exe)) return true;
  if (seg.exe === "node" && seg.args.includes("--test")) return true;
  const sub =
    seg.exe === "go"
      ? (goSubcommandArgs(seg.args)[0]?.toLowerCase() ?? "")
      : firstNonFlagArg(seg.args);
  if (
    (seg.exe === "go" ||
      seg.exe === "cargo" ||
      seg.exe === "npm" ||
      seg.exe === "pnpm" ||
      seg.exe === "bun" ||
      seg.exe === "yarn" ||
      seg.exe === "dotnet") &&
    sub === "test"
  ) {
    return true;
  }
  if (
    (seg.exe === "python" || seg.exe === "python3" || seg.exe === "py") &&
    seg.args.includes("-m")
  ) {
    const mIdx = seg.args.indexOf("-m");
    const mod = seg.args[mIdx + 1]?.toLowerCase();
    if (mod === "pytest" || mod === "unittest") return true;
  }
  return false;
}

function isGrepSegment(seg: CommandSegment): boolean {
  if (
    seg.exe === "rg" ||
    seg.exe === "ripgrep" ||
    seg.exe === "grep" ||
    seg.exe === "egrep" ||
    seg.exe === "fgrep"
  ) {
    return true;
  }
  if (seg.exe === "git" && gitSubcommandArgs(seg.args)[0]?.toLowerCase() === "grep") return true;
  return false;
}

function isSearchSegment(seg: CommandSegment): boolean {
  return (
    isGrepSegment(seg) || seg.exe === "findstr" || seg.exe === "select-string" || seg.exe === "sls"
  );
}

/** Classify pipelines made up entirely of file inspection commands. */
export function classifyFileInspection(
  segments: readonly CommandSegment[],
): "read" | "search" | null {
  const active = segments.filter((s) => !NAV_EXES.has(s.exe));
  if (active.length === 0) return null;
  if (active.every((s) => FILE_INSPECT_EXES.has(s.exe))) return "read";
  if (active.every((s) => FILE_INSPECT_EXES.has(s.exe) || isSearchSegment(s))) return "search";
  return null;
}

/** Search output whose layout or colors the caller asked for: `--json`, `--heading`, `--pretty` or `rg -p`. */
export function requestsFormattedGrep(seg: CommandSegment): boolean {
  if (!isGrepSegment(seg)) return false;
  const isRg = seg.exe === "rg" || seg.exe === "ripgrep";
  const end = seg.args.indexOf("--");
  const options = end === -1 ? seg.args : seg.args.slice(0, end);
  return options.some(
    (a) =>
      a === "--json" ||
      a === "--heading" ||
      a === "--pretty" ||
      // `p` after boolean flags only: in `-tpy` or `-g*.php` it belongs to the value.
      (isRg && /^-[abcFHiIlLnNoPqsSUuvwxz0.]*p/.test(a)),
  );
}

export function isCompilerSegment(seg: CommandSegment): boolean {
  if (DIRECT_COMPILER_EXES.has(seg.exe)) return true;
  const sub =
    seg.exe === "go"
      ? (goSubcommandArgs(seg.args)[0]?.toLowerCase() ?? "")
      : firstNonFlagArg(seg.args);
  if (
    seg.exe === "cargo" &&
    (sub === "build" || sub === "check" || sub === "clippy" || sub === "doc")
  )
    return true;
  if (seg.exe === "go" && (sub === "build" || sub === "vet" || sub === "generate")) return true;
  if (seg.exe === "dotnet" && (sub === "build" || sub === "publish")) return true;
  return false;
}
