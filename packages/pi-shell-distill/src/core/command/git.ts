import { isLongOptionPrefix } from "./options.ts";
import type { CommandSegment } from "./segments.ts";

type GitColorMode = "always" | "auto" | "never";

function parseGitColorMode(raw: string): GitColorMode | null {
  const val = raw.trim().toLowerCase();
  if (val === "never" || val === "false" || val === "no" || val === "off" || val === "0")
    return "never";
  if (val === "always") return "always";
  if (
    val === "auto" ||
    val === "true" ||
    val === "yes" ||
    val === "on" ||
    val === "1" ||
    val === ""
  )
    return "auto";
  return null;
}

/**
 * Detect `git diff` / `git show` / `git log` commands whose effective color setting will NOT emit
 * Git ANSI codes (either explicitly disabled via `--no-color`/`--color=never`/`-c color.diff=never|off`,
 * with `color.diff` taking precedence over `color.ui`, or default `auto` piped downstream), meaning
 * any ESC bytes in stdout are literal file content.
 */
export function gitCommandDisablesColor(
  segments: readonly CommandSegment[],
  isColoredGitDiff = false,
): boolean {
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    if (seg.exe !== "git") continue;
    const sub = gitSubcommandArgs(seg.args);
    const subCmd = sub[0]?.toLowerCase();
    if (subCmd !== "diff" && subCmd !== "show" && subCmd !== "log") continue;
    let cfgColorDiff: GitColorMode | null = null;
    let cfgColorUi: GitColorMode | null = null;
    const globalEnd = seg.args.length - sub.length;
    for (let gi = 0; gi < globalEnd; gi++) {
      const ga = seg.args[gi];
      let cfg: string | null = null;
      if (ga === "-c" && gi + 1 < globalEnd) cfg = seg.args[++gi];
      else if (ga.startsWith("-c") && ga.length > 2) cfg = ga.slice(2);
      else if (
        ga === "-C" ||
        ga === "--git-dir" ||
        ga === "--work-tree" ||
        ga === "--namespace" ||
        ga === "--super-prefix" ||
        ga === "--config-env"
      ) {
        gi++;
      }
      if (cfg !== null) {
        const eqIdx = cfg.indexOf("=");
        const key = (eqIdx === -1 ? cfg : cfg.slice(0, eqIdx)).trim().toLowerCase();
        const val = eqIdx === -1 ? "true" : cfg.slice(eqIdx + 1);
        const parsed = parseGitColorMode(val);
        if (parsed !== null) {
          if (key === "color.diff") cfgColorDiff = parsed;
          else if (key === "color.ui") cfgColorUi = parsed;
        }
      }
    }
    // Git precedence: specific `color.diff` overrides generic `color.ui` regardless of `-c` order.
    let mode: GitColorMode = cfgColorDiff ?? cfgColorUi ?? "auto";
    // Git subcommand options that consume a required detached next argv: diff options follow Git's
    // parse-options unambiguous prefix rules (empirically verified against Git 2.52), while revision
    // options (`git log`/`show`) require exact spelling; optional-attached flags (`--abbrev`, `--unified`,
    // `--pretty`, `--notes`, `--branches`, `--tags`, `--remotes`, `--word-diff`, `--format`, `-X`) are excluded.
    const GIT_SHORT_VALUE_OPTS = new Set(["-I", "-S", "-G", "-O", "-L", "-n"]);
    const GIT_LONG_VALUE_OPTS: ReadonlyArray<readonly [string, number]> = [
      ["--ignore-matching-lines", 10], // --ignore-m...
      ["--output", 8], // exact (--output-indicator-* shares --output-)
      ["--find-object", 8], // --find-o...
      ["--src-prefix", 4], // --sr...
      ["--dst-prefix", 4], // --ds...
      ["--line-prefix", 3], // --l...
      ["--diff-filter", 8], // --diff-f...
      ["--diff-algorithm", 8], // --diff-a...
      ["--word-diff-regex", 12], // --word-diff-... (not --word-diff)
      ["--ws-error-highlight", 4], // --ws...
      ["--inter-hunk-context", 5], // --int...
      ["--anchored", 4], // --an...
      ["--rotate-to", 4], // --ro...
      ["--skip-to", 4], // --sk...
      ["--output-indicator-new", 20], // --output-indicator-n...
      ["--output-indicator-old", 20], // --output-indicator-o...
      ["--output-indicator-context", 20], // --output-indicator-c...
      ["--author", 8],
      ["--committer", 11],
      ["--grep", 6],
      ["--grep-reflog", 13],
      ["--since", 7],
      ["--since-as-filter", 17],
      ["--after", 7],
      ["--until", 7],
      ["--before", 8],
      ["--max-count", 11],
      ["--skip", 6],
      ["--date", 6],
      ["--encoding", 10],
      ["--glob", 6],
      ["--exclude", 9],
      ["--exclude-hidden", 16],
      ["--decorate-refs", 15],
      ["--decorate-refs-exclude", 23],
      ["--diff-merges", 13],
      ["--color-moved-ws", 14], // --color-moved-...
    ];
    const gitSubcmdConsumesNextArg = (arg: string): boolean => {
      if (GIT_SHORT_VALUE_OPTS.has(arg)) return true;
      if (!arg.startsWith("--") || arg.includes("=")) return false;
      for (const [full, minLen] of GIT_LONG_VALUE_OPTS) {
        if (arg.length >= minLen && full.startsWith(arg)) return true;
      }
      return false;
    };
    let hasBlobRevArg = false;
    let hasUncoloredCustomFormat = false;
    const BUILTIN_LOG_FORMATS = new Set([
      "oneline",
      "short",
      "medium",
      "full",
      "fuller",
      "reference",
      "raw",
    ]);
    for (let ai = 1; ai < sub.length; ai++) {
      const arg = sub[ai];
      if (arg === "--") break;
      if (gitSubcmdConsumesNextArg(arg)) {
        ai++;
        continue;
      }
      const low = arg.toLowerCase();
      if (low === "--no-color") {
        mode = "never";
      } else if (low === "--color") {
        mode = "always";
      } else if (low.startsWith("--color=")) {
        const parsed = parseGitColorMode(low.slice("--color=".length));
        if (parsed !== null) mode = parsed;
      } else if (subCmd === "show" && !arg.startsWith("-") && arg.includes(":")) {
        // `git show <rev>:<path>` (or `:0:<path>`) emits raw blob bytes verbatim even under `--color=always`.
        hasBlobRevArg = true;
      } else if (subCmd === "log" && low === "--oneline") {
        hasUncoloredCustomFormat = false;
      } else if (subCmd === "log" && (low.startsWith("--format=") || low.startsWith("--pretty="))) {
        const fmt = arg.slice(arg.indexOf("=") + 1);
        const fmtLow = fmt.toLowerCase();
        // Replace escaped `%%` pairs with a NUL sentinel (not empty string) so neither `%%C`
        // nor `%C%%red` can manufacture a fake Git `%C` color placeholder.
        const fmtUnescaped = fmt.replace(/%%/g, "\0");
        const hasGitColorPlaceholder = /%C(?:red|green|blue|reset|\()/.test(fmtUnescaped);
        hasUncoloredCustomFormat = !BUILTIN_LOG_FORMATS.has(fmtLow) && !hasGitColorPlaceholder;
      }
    }
    if (
      mode === "never" ||
      mode === "auto" ||
      hasBlobRevArg ||
      (subCmd === "show" && !isColoredGitDiff) ||
      (subCmd === "log" && !isColoredGitDiff && hasUncoloredCustomFormat)
    ) {
      return true;
    }
  }
  return false;
}

/** Detect `git diff` / `git show` / `git log` non-standard output formats (word-diff, custom output indicators, or line-prefix, including Git abbreviations like `--l=`). */
export function gitCommandUsesNonStandardDiff(segments: readonly CommandSegment[]): boolean {
  for (const seg of segments) {
    if (seg.exe !== "git") continue;
    const sub = gitSubcommandArgs(seg.args);
    const subCmd = sub[0]?.toLowerCase();
    const isDiffSubcmd = subCmd === "diff" || subCmd === "show" || subCmd === "log";
    for (const arg of sub.slice(1)) {
      if (arg === "--") break;
      if (
        isLongOptionPrefix(arg, "--word-diff", 6) ||
        isLongOptionPrefix(arg, "--word-diff-regex", 12) ||
        isLongOptionPrefix(arg, "--color-words", 9) ||
        isLongOptionPrefix(arg, "--output-indicator-new", 10) ||
        isLongOptionPrefix(arg, "--output-indicator-old", 10) ||
        isLongOptionPrefix(arg, "--output-indicator-context", 10) ||
        (isDiffSubcmd && isLongOptionPrefix(arg, "--line-prefix", 3))
      ) {
        return true;
      }
    }
  }
  return false;
}

const GIT_DIFF_SHORT_VAL_FLAGS = new Set(["S", "G", "O", "U", "C", "M", "B", "l", "X", "I"]);
const GIT_DIFF_SHORT_NEXT_ARG_FLAGS = new Set(["S", "G", "O", "I"]);

/** Extract explicit `--src-prefix` / `--dst-prefix` / `--no-prefix` / `-R` values from `git diff` / `git show` command segments. */
export function extractGitDiffPrefixes(segments: readonly CommandSegment[]): {
  srcPrefix?: string;
  dstPrefix?: string;
  reversed?: boolean;
} {
  let srcPrefix: string | undefined;
  let dstPrefix: string | undefined;
  let reversed = false;
  for (const seg of segments) {
    if (seg.exe !== "git") continue;
    const sub = gitSubcommandArgs(seg.args);
    const subCmd = sub[0]?.toLowerCase();
    if (subCmd !== "diff" && subCmd !== "show" && subCmd !== "log") continue;
    const globalEnd = seg.args.length - sub.length;
    let cfgNoPrefix = false;
    for (let gi = 0; gi < globalEnd; gi++) {
      const ga = seg.args[gi];
      let cfg: string | null = null;
      if (ga === "-c" && gi + 1 < globalEnd) {
        cfg = seg.args[++gi];
      } else if (ga.startsWith("-c") && ga.length > 2) {
        cfg = ga.slice(2);
      } else if (
        ga === "-C" ||
        ga === "--git-dir" ||
        ga === "--work-tree" ||
        ga === "--namespace" ||
        ga === "--super-prefix" ||
        ga === "--config-env"
      ) {
        gi++;
      }
      if (cfg !== null) {
        const eqIdx = cfg.indexOf("=");
        const key = (eqIdx === -1 ? cfg : cfg.slice(0, eqIdx)).trim().toLowerCase();
        const val = eqIdx === -1 ? "true" : cfg.slice(eqIdx + 1);
        if (key === "diff.srcprefix") {
          srcPrefix = val;
        } else if (key === "diff.dstprefix") {
          dstPrefix = val;
        } else if (key === "diff.noprefix") {
          const vLow = val.trim().toLowerCase();
          if (vLow === "true" || vLow === "yes" || vLow === "on" || vLow === "1") {
            cfgNoPrefix = true;
          } else if (
            vLow === "false" ||
            vLow === "no" ||
            vLow === "off" ||
            vLow === "0" ||
            vLow === ""
          ) {
            cfgNoPrefix = false;
          }
        }
      }
    }
    if (cfgNoPrefix) {
      srcPrefix = "";
      dstPrefix = "";
    }
    const subArgs = sub.slice(1);
    for (let i = 0; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (arg === "--") break;
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j];
          if (ch === "R") {
            reversed = true;
          } else if (GIT_DIFF_SHORT_VAL_FLAGS.has(ch)) {
            // Stop scanning cluster once a value-taking flag (e.g. `-SR` pickaxe search for `R`) consumes the rest.
            if (
              j === arg.length - 1 &&
              GIT_DIFF_SHORT_NEXT_ARG_FLAGS.has(ch) &&
              i + 1 < subArgs.length
            ) {
              i++;
            }
            break;
          }
        }
      } else if (isLongOptionPrefix(arg, "--src-prefix", 5)) {
        const eqIdx = arg.indexOf("=");
        srcPrefix =
          eqIdx === -1 ? (i + 1 < subArgs.length ? subArgs[++i] : "") : arg.slice(eqIdx + 1);
      } else if (isLongOptionPrefix(arg, "--dst-prefix", 5)) {
        const eqIdx = arg.indexOf("=");
        dstPrefix =
          eqIdx === -1 ? (i + 1 < subArgs.length ? subArgs[++i] : "") : arg.slice(eqIdx + 1);
      } else if (isLongOptionPrefix(arg, "--no-prefix", 6)) {
        srcPrefix = "";
        dstPrefix = "";
      }
    }
  }
  return { srcPrefix, dstPrefix, ...(reversed ? { reversed: true } : {}) };
}

/** Extract configured `git diff --line-prefix=<prefix>` values (including Git's shortest unique abbreviation `--lin=`) so prefixed patches are still recognized as git diffs. */
export function extractGitLinePrefixes(segments: readonly CommandSegment[]): string[] {
  const prefixes: string[] = [];
  for (const seg of segments) {
    if (seg.exe !== "git") continue;
    for (let i = 0; i < seg.args.length; i++) {
      const arg = seg.args[i];
      if (arg === "--") break;
      if (isLongOptionPrefix(arg, "--line-prefix", 5)) {
        const eqIdx = arg.indexOf("=");
        const val =
          eqIdx === -1 ? (i + 1 < seg.args.length ? seg.args[++i] : "") : arg.slice(eqIdx + 1);
        if (val.length > 0) prefixes.push(val);
      }
    }
  }
  return prefixes;
}

/** Return `git` arguments starting at its subcommand, skipping leading global options like `git -C dir -c k=v ...`. */
export function gitSubcommandArgs(args: readonly string[]): readonly string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (
      a === "-C" ||
      a === "-c" ||
      a === "--git-dir" ||
      a === "--work-tree" ||
      a === "--namespace" ||
      a === "--super-prefix" ||
      a === "--config-env"
    ) {
      i += 2;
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
