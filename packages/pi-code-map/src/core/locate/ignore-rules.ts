import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandHomeDir } from "../lines.ts";
import { globToRegExp, toUtf8ByteString } from "./globs.ts";

export interface IgnoreRule {
  /** Precedence tier matching ripgrep: -1 = global git excludes, 0 = .git/info/exclude, 1 = .gitignore, 2 = .ignore, 3 = .rgignore. */
  readonly tier: -1 | 0 | 1 | 2 | 3;
  readonly baseAbsDir: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly re: RegExp;
}

interface GitContext {
  readonly root: string;
  readonly gitDir: string;
  readonly commonGitDir: string;
}

export function normAbsPath(p: string): string {
  const n = resolve(p).replace(/\\/g, "/");
  return n.length > 1 && n.endsWith("/") && !/^[A-Za-z]:\/$/.test(n) ? n.slice(0, -1) : n;
}

function resolveCommonGitDir(gitDir: string): string {
  const commonFile = join(gitDir, "commondir");
  if (!existsSync(commonFile)) return gitDir;
  try {
    const rel = readFileSync(commonFile, "utf8").trim();
    if (rel) return resolve(gitDir, rel);
  } catch {
    // Fall back to gitDir itself if commondir is unreadable.
  }
  return gitDir;
}

export function resolveGitDirAt(dir: string): { gitDir: string; commonGitDir: string } | null {
  const dotGit = join(dir, ".git");
  if (!existsSync(dotGit)) return null;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, commonGitDir: resolveCommonGitDir(dotGit) };
    if (st.isFile()) {
      const content = readFileSync(dotGit, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(content);
      if (m) {
        const gitDir = resolve(dir, m[1].trim());
        return { gitDir, commonGitDir: resolveCommonGitDir(gitDir) };
      }
    }
  } catch {
    // Ignore unreadable .git entry.
  }
  return null;
}

export function findGitContext(startDir: string): GitContext | null {
  let cur = resolve(startDir);
  while (true) {
    const resolved = resolveGitDirAt(cur);
    if (resolved) return { root: cur, ...resolved };
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function resolveGlobalGitExcludesPath(): string | null {
  const xdgBase = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const configCandidates: string[] = [];
  if (process.env.GIT_CONFIG_GLOBAL !== undefined) {
    const envGlobal = process.env.GIT_CONFIG_GLOBAL.trim();
    if (envGlobal) configCandidates.push(expandHomeDir(envGlobal));
  } else {
    // Git reads XDG config (`$XDG_CONFIG_HOME/git/config` or `~/.config/git/config`) before `~/.gitconfig`,
    // so later `~/.gitconfig` assignments take precedence.
    configCandidates.push(join(xdgBase, "git", "config"));
    configCandidates.push(join(homedir(), ".gitconfig"));
  }
  let configuredPath: string | null = null;
  for (const cfgPath of configCandidates) {
    if (!existsSync(cfgPath)) continue;
    try {
      const raw = readFileSync(cfgPath, "utf8");
      let inCore = false;
      for (const line of raw.split(/\r?\n/)) {
        const sec = /^\s*\[([^\]]+)\]/.exec(line);
        if (sec) {
          inCore = sec[1].trim().toLowerCase() === "core";
          continue;
        }
        if (inCore) {
          const m = /^\s*excludesfile\s*=\s*(.+?)\s*$/i.exec(line);
          if (m) {
            const val = m[1].replace(/^["']|["']$/g, "");
            if (val) configuredPath = resolve(expandHomeDir(val));
          }
        }
      }
    } catch {
      // Ignore unreadable git config file.
    }
  }
  if (configuredPath) return configuredPath;
  const defaultPath = join(xdgBase, "git", "ignore");
  return existsSync(defaultPath) ? defaultPath : null;
}

function stripUnescapedTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    let bs = 0;
    for (let k = end - 2; k >= 0 && line[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function parseIgnoreFileRules(
  filePath: string,
  baseAbsDir: string,
  tier: -1 | 0 | 1 | 2 | 3,
): IgnoreRule[] {
  if (!existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripUnescapedTrailingSpaces(rawLine);
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    let pat = negated ? line.slice(1) : line;
    const dirOnly = pat.endsWith("/");
    if (dirOnly) pat = pat.slice(0, -1);
    const leadingSlash = pat.startsWith("/");
    if (leadingSlash) pat = pat.slice(1);
    if (!pat) continue;
    const anchored = leadingSlash || pat.includes("/");
    // Match ripgrep's UTF-8 byte-level glob semantics (`?.ts` never matches multi-byte `é.ts`) and skip malformed patterns (`[z-a]`).
    try {
      const re = globToRegExp(toUtf8ByteString(pat), anchored);
      rules.push({ tier, baseAbsDir, negated, dirOnly, re });
    } catch {
      // Skip invalid ignore rule pattern (e.g. out-of-order range `[z-a]`).
    }
  }
  return rules;
}

export function loadRepoLocalExcludeRules(gitCtx: {
  root: string;
  gitDir: string;
  commonGitDir: string;
}): IgnoreRule[] {
  const baseAbsDir = normAbsPath(gitCtx.root);
  const rules: IgnoreRule[] = [];
  const globalExcludes = resolveGlobalGitExcludesPath();
  if (globalExcludes) {
    rules.push(...parseIgnoreFileRules(globalExcludes, baseAbsDir, -1));
  }
  rules.push(...parseIgnoreFileRules(join(gitCtx.commonGitDir, "info", "exclude"), baseAbsDir, 0));
  if (gitCtx.commonGitDir !== gitCtx.gitDir) {
    rules.push(...parseIgnoreFileRules(join(gitCtx.gitDir, "info", "exclude"), baseAbsDir, 0));
  }
  return rules;
}

export function loadIgnoreRules(dir: string, includeGitIgnore: boolean): IgnoreRule[] {
  const baseAbsDir = normAbsPath(dir);
  const rules: IgnoreRule[] = [];
  if (includeGitIgnore) {
    rules.push(...parseIgnoreFileRules(join(dir, ".gitignore"), baseAbsDir, 1));
  }
  rules.push(...parseIgnoreFileRules(join(dir, ".ignore"), baseAbsDir, 2));
  rules.push(...parseIgnoreFileRules(join(dir, ".rgignore"), baseAbsDir, 3));
  return rules;
}

export function isIgnoredByRules(
  absPath: string,
  isDir: boolean,
  rules: readonly IgnoreRule[],
  rootAbsDir?: string,
): boolean {
  if (rules.length === 0) return false;
  const norm = normAbsPath(absPath);
  let ignored = false;
  // Evaluate tiers in ripgrep precedence order: global (-1) -> info/exclude (0) -> .gitignore (1) -> .ignore (2) -> .rgignore (3).
  for (const tier of [-1, 0, 1, 2, 3] as const) {
    for (const r of rules) {
      if (r.tier !== tier) continue;
      let localPath: string;
      const prefix = r.baseAbsDir.endsWith("/") ? r.baseAbsDir : `${r.baseAbsDir}/`;
      if (norm.startsWith(prefix)) {
        localPath = norm.slice(prefix.length);
      } else {
        continue;
      }

      if (r.dirOnly && !isDir) {
        const parts = localPath.split("/");
        let minSeg = 1;
        if (rootAbsDir?.startsWith(prefix)) {
          const rootRel = rootAbsDir.slice(prefix.length);
          minSeg = rootRel ? rootRel.split("/").length + 1 : 1;
        }
        let matchedDir = false;
        for (let i = minSeg; i < parts.length; i++) {
          if (r.re.test(toUtf8ByteString(parts.slice(0, i).join("/")))) {
            matchedDir = true;
            break;
          }
        }
        if (matchedDir) ignored = !r.negated;
        continue;
      }
      if (r.re.test(toUtf8ByteString(localPath))) {
        ignored = !r.negated;
      }
    }
  }
  return ignored;
}
