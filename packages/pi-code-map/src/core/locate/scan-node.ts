import { type Dirent, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDirAllowedByGlobs, isDirExcludedByGlobs, matchesGlobs } from "./globs.ts";
import { throwIfAborted } from "../abort.ts";
import {
  findGitContext,
  type IgnoreRule,
  isIgnoredByRules,
  loadIgnoreRules,
  loadRepoLocalExcludeRules,
  normAbsPath,
  resolveGitDirAt,
} from "./ignore-rules.ts";
import {
  createLineMatcher,
  fatalUtf8Decoder,
  matchLines,
  MAX_MATCHES_PER_FILE,
  MAX_SCAN_FILE_BYTES,
  type RawMatch,
  type ScanRequest,
  type ScanResult,
  toDisplayPath,
} from "./scan.ts";

const MAX_NODE_SCAN_FILES = 2_000;

/** Pure-Node recursive fallback when ripgrep is unavailable (honors caller globs, enclosing/nested Git worktrees, global excludes, and ancestor `.ignore`/`.rgignore`). */
export async function scanWithNode({
  cwd,
  targetPath,
  plan: scanPlan,
  globs,
  noIgnore,
  signal,
}: ScanRequest): Promise<ScanResult> {
  throwIfAborted(signal);
  const matchesLine = createLineMatcher(scanPlan);
  const st = statSync(targetPath);
  const matches: RawMatch[] = [];
  const files: string[] = [];
  let hitCap = false;
  let fileLimit: number | undefined;

  const hasPositiveGlob = Boolean(
    globs?.some((g) => {
      const trimmed = g.trim();
      return trimmed.length > 0 && !trimmed.startsWith("!");
    }),
  );

  const yieldToTimers = () => new Promise<void>((r) => setTimeout(r, 0));

  if (st.isFile()) {
    // Ripgrep searches an explicitly named positional file without applying ignore rules.
    const rel = toDisplayPath(cwd, targetPath);
    if (matchesGlobs(rel, globs)) {
      files.push(targetPath);
    }
  } else {
    const gitCtx = findGitContext(targetPath);
    const rootInGitRepo = gitCtx !== null;
    const normRoot = normAbsPath(targetPath);

    // Walk ALL ancestors from filesystem root down to `dirname(targetPath)`, loading `.ignore`/`.rgignore`
    // everywhere and Git rules (global excludes, `info/exclude`, `.gitignore`) only inside the enclosing Git root.
    const initialRules: IgnoreRule[] = [];
    if (!noIgnore) {
      if (gitCtx) {
        initialRules.push(...loadRepoLocalExcludeRules(gitCtx));
      }
      const ancestors: string[] = [];
      let cur = dirname(targetPath);
      if (cur !== targetPath) {
        while (true) {
          ancestors.push(cur);
          const parent = dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
      ancestors.reverse();
      const normGitRoot = gitCtx ? normAbsPath(gitCtx.root) : null;
      for (const anc of ancestors) {
        const normAnc = normAbsPath(anc);
        const insideGit =
          normGitRoot !== null &&
          (normAnc === normGitRoot ||
            normAnc.startsWith(normGitRoot.endsWith("/") ? normGitRoot : `${normGitRoot}/`));
        initialRules.push(...loadIgnoreRules(anc, insideGit));
      }
    }
    let walkedDirs = 0;
    let walkedEntries = 0;
    const walk = async (
      dir: string,
      inheritedRules: readonly IgnoreRule[],
      inGitRepo: boolean,
      isRootDir: boolean,
    ) => {
      throwIfAborted(signal);
      if (signal && (++walkedDirs & 31) === 0) {
        await yieldToTimers();
        throwIfAborted(signal);
      }
      if (files.length >= MAX_NODE_SCAN_FILES) {
        fileLimit = MAX_NODE_SCAN_FILES;
        return;
      }
      let activeRules = inheritedRules;
      let nextInGitRepo = inGitRepo;
      if (!noIgnore) {
        let baseRules = inheritedRules;
        const addedRules: IgnoreRule[] = [];
        // Detect nested Git repository roots even when already inside an outer Git repo,
        // resetting outer Git-specific rules (tiers -1/0/1) at the nested repo boundary like ripgrep.
        if (!isRootDir) {
          const nestedGit = resolveGitDirAt(dir);
          if (nestedGit) {
            nextInGitRepo = true;
            baseRules = inheritedRules.filter((r) => r.tier >= 2);
            addedRules.push(...loadRepoLocalExcludeRules({ root: dir, ...nestedGit }));
          }
        }
        addedRules.push(...loadIgnoreRules(dir, nextInGitRepo));
        if (baseRules !== inheritedRules || addedRules.length > 0) {
          activeRules = [...baseRules, ...addedRules];
        }
      }
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));
      for (const e of entries) {
        if (signal && (++walkedEntries & 127) === 0) {
          await yieldToTimers();
          throwIfAborted(signal);
        }
        const full = join(dir, e.name);
        const rel = toDisplayPath(cwd, full);
        if (e.isDirectory()) {
          if (e.name === ".git") continue;
          if (isDirExcludedByGlobs(rel, globs)) continue;
          const dirAllowedByGlob = isDirAllowedByGlobs(rel, globs);
          // Match ripgrep's hidden-directory policy even under `--no-ignore`: skip dot-dirs unless a positive glob matches the dir itself.
          if (e.name.startsWith(".") && !dirAllowedByGlob) continue;
          if (!noIgnore && !dirAllowedByGlob && isIgnoredByRules(full, true, activeRules, normRoot))
            continue;
          await walk(full, activeRules, nextInGitRepo, false);
        } else if (e.isFile()) {
          // Apply caller file globs BEFORE hidden-file and file-level ignore checks (matching rg --glob precedence).
          if (!matchesGlobs(rel, globs)) continue;
          if (!hasPositiveGlob && e.name.startsWith(".")) continue;
          if (!noIgnore && !hasPositiveGlob && isIgnoredByRules(full, false, activeRules, normRoot))
            continue;
          files.push(full);
          if (files.length >= MAX_NODE_SCAN_FILES) {
            fileLimit = MAX_NODE_SCAN_FILES;
            return;
          }
        }
      }
    };
    await walk(targetPath, initialRules, rootInGitRepo, true);
  }

  for (let fi = 0; fi < files.length; fi++) {
    if (signal && (fi & 7) === 0) {
      // Yield to the timer phase on periodic batches so `setTimeout(() => controller.abort(), 0)` cancels promptly.
      await yieldToTimers();
      throwIfAborted(signal);
    }
    const absPath = files[fi];
    const relPath = toDisplayPath(cwd, absPath);
    let fstat: Stats;
    try {
      fstat = statSync(absPath);
    } catch {
      continue;
    }
    if (fstat.size === 0 || fstat.size > MAX_SCAN_FILE_BYTES) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(absPath);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    let text: string;
    try {
      text = fatalUtf8Decoder.decode(buf);
    } catch {
      continue;
    }
    // Regexes may hold `^` and `$`, so only literals can be looked up in the whole text first.
    if (scanPlan.regexes.length === 0) {
      const lower = text.toLowerCase();
      if (!scanPlan.literals.some((q) => lower.includes(q.toLowerCase()))) continue;
    }
    const fileMatches = matchLines(absPath, relPath, text, matchesLine);
    if (fileMatches.length >= MAX_MATCHES_PER_FILE) hitCap = true;
    for (const match of fileMatches) matches.push(match);
  }
  return { matches, hitCap, fileLimit };
}
