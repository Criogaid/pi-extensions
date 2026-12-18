/**
 * Agent definitions: Markdown files whose frontmatter presets a new session's model, thinking level and
 * tools under a name, and whose body is its role. Bundled agents ship in the package's `agents/`, user agents
 * live in `~/.pi/agent/agents/`, project agents in the nearest `.pi/agents/` at or above the cwd. Project
 * agents load only in a trusted project; each source wins over the ones before it for an agent of the same
 * name. Files are read on every use, so an edit applies to the next session.
 *
 * Discovery is adapted from Pi's official examples/extensions/subagent (agents.ts, MIT).
 */

import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "./names.ts";

type AgentScope = "bundled" | "user" | "project";

export interface AgentDefinition {
  name: string;
  description: string;
  /** Tool names or `*` patterns, as a run gives them. Absent: the default. */
  tools?: string[];
  model?: string;
  thinking?: ThinkingLevel;
  role: string;
  scope: AgentScope;
}

/** Values are `unknown`: `parseFrontmatter` runs a real YAML parser. */
type Frontmatter = {
  name?: unknown;
  description?: unknown;
  tools?: unknown;
  model?: unknown;
  thinking?: unknown;
};

/** `read, grep` and `[read, grep]` are both in use. */
function nameList(value: string | string[] | null | undefined): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = typeof value === "string" ? value.split(",") : value;
  return raw.map((entry) => entry.trim()).filter(Boolean);
}

/** The agents this package ships. */
function bundledAgentsDir(): string {
  return fileURLToPath(new URL("../../agents/", import.meta.url));
}

export function userAgentsDir(): string {
  return join(getAgentDir(), "agents");
}

/** Project configuration directories, nearest first, including levels with no configuration. */
export function* projectConfigDirs(cwd: string): Generator<string> {
  for (let dir = cwd; ; dir = dirname(dir)) {
    yield join(dir, CONFIG_DIR_NAME);
    if (dirname(dir) === dir) return;
  }
}

/** The nearest `.pi/<name>` at or above `cwd` that is a file or a directory, as asked. */
export function findNearestConfig(
  cwd: string,
  name: string,
  kind: "file" | "directory",
): string | undefined {
  for (const dir of projectConfigDirs(cwd)) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) {
      const stat = statSync(candidate);
      if (kind === "file" ? stat.isFile() : stat.isDirectory()) return candidate;
    }
  }
  return undefined;
}

/** The nearest `.pi/agents` directory at or above `cwd`. */
function findProjectAgentsDir(cwd: string): string | undefined {
  return findNearestConfig(cwd, "agents", "directory");
}

function parseAgent(content: string, scope: AgentScope): AgentDefinition | undefined {
  const { frontmatter, body } = parseFrontmatter<Frontmatter>(content);
  if (typeof frontmatter.name !== "string") return undefined;
  const name = frontmatter.name.trim();
  if (!name) throw new Error("name must not be blank.");
  if (typeof frontmatter.description !== "string") throw new Error("description must be a string.");
  const { model, tools, thinking } = frontmatter;
  if (model !== undefined && model !== null && typeof model !== "string") {
    throw new Error("model must be a string or empty.");
  }
  if (
    tools !== undefined &&
    tools !== null &&
    typeof tools !== "string" &&
    !(Array.isArray(tools) && tools.every((entry) => typeof entry === "string"))
  ) {
    throw new Error("tools must be a comma-separated string, a list of strings, or null.");
  }
  if (
    thinking !== undefined &&
    thinking !== null &&
    !THINKING_LEVELS.includes(thinking as ThinkingLevel)
  ) {
    throw new Error(`thinking "${thinking}" is not one of ${THINKING_LEVELS.join(", ")}.`);
  }
  return {
    name,
    description: frontmatter.description,
    tools: nameList(tools),
    model: model ?? undefined,
    thinking: (thinking ?? undefined) as ThinkingLevel | undefined,
    role: body.trim(),
    scope,
  };
}

/** A regular file, or a symlink that resolves to one; a link to a directory or a broken link is not an agent. */
function isFileEntry(dir: string, entry: Dirent): boolean {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(dir, entry.name)).isFile();
  } catch {
    return false;
  }
}

/** Skip unusable files and collect their diagnostics without hiding the other agents. */
function loadDir(
  dir: string | undefined,
  scope: AgentScope,
  problems: string[],
): AgentDefinition[] {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".md") && isFileEntry(dir, entry))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const file = join(dir, entry.name);
      try {
        return parseAgent(readFileSync(file, "utf8"), scope) ?? [];
      } catch (error) {
        problems.push(
          `Agent file ${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      }
    });
}

/** Agents by name; of two with the same name, the later one wins. */
function byName(
  agents: AgentDefinition[],
  into = new Map<string, AgentDefinition>(),
): Map<string, AgentDefinition> {
  for (const agent of agents) into.set(agent.name, agent);
  return into;
}

/** Every agent available from `cwd`, by name; a user agent replaces a bundled one, a project agent both. */
export function discoverAgents(
  cwd: string,
  projectTrusted: boolean,
  problems: string[],
): AgentDefinition[] {
  const agents = byName(loadDir(bundledAgentsDir(), "bundled", problems));
  byName(loadDir(userAgentsDir(), "user", problems), agents);
  if (projectTrusted) byName(loadDir(findProjectAgentsDir(cwd), "project", problems), agents);
  return [...agents.values()].sort((a, b) => a.name.localeCompare(b.name));
}
