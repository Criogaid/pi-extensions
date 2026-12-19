/**
 * The Pi sessions behind subagents: what each is built from, and opening, checking and closing them.
 *
 * Session construction is adapted from tintinweb/pi-subagents (agent-runner.ts, MIT).
 */

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import {
  type AgentSession,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  hasTrustRequiringProjectResources,
  type ModelRegistry,
  ProjectTrustStore,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { SubagentError } from "./errors.ts";
import { type ParentCall, ParentTools } from "./mcp.ts";
import { resolveModel } from "./models.ts";
import { OWN_TOOLS, WORKFLOW_SKILL } from "./names.ts";
import type { SessionSpec } from "./spec.ts";

/** Pi's built-in extensions the parent session loaded. A subagent never gets one the parent lacks. */
interface Builtins {
  codemode: boolean;
  toolSearch: boolean;
}

/** Values captured from the dispatching tool call, so background work never touches a stale context. */
export interface Host {
  modelRegistry: ModelRegistry;
  cwd: string;
  projectTrusted: boolean;
  parentSessionFile?: string;
  parentSessionDir: string;
  builtins: Builtins;
  /** Context of the dispatching `subagent` call; the subagent's MCP tools run through it. */
  parent: ParentCall;
  /**
   * Extensions a subagent must not load: this one, and the providers of the parent's MCP tools, whose own
   * implementations would run in the subagent instead of through the parent.
   */
  excludedExtensions: string[];
}

/** A spec whose session was opened, with the digest of the runtime it was first opened with. */
export type BoundSpec = SessionSpec & { readonly runtime: string };
/** An open session. It stays `pending` until its spec is recorded in the parent session. */
export type LiveSession = {
  state: "pending" | "recorded";
  readonly spec: BoundSpec;
  readonly session: AgentSession;
  readonly parentTools: ParentTools;
};

/** A session is `cold` until a run opens it. */
export type SessionResource = { readonly state: "cold"; readonly spec: SessionSpec } | LiveSession;

/**
 * What a subagent runtime is built from, besides its spec. Saved sessions keep a digest of its JSON, so any
 * change to its fields, their order or how a value is written refuses every saved session's continuation.
 */
interface RuntimeConfig {
  tools: string[];
  excludeTools: string[];
  disabledBuiltinExtensions: string[];
  projectTrusted: boolean;
}

/** Short enough to persist with every spec. */
function digest(config: RuntimeConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function runtimeConfig(host: Host, spec: SessionSpec): RuntimeConfig {
  return {
    // Pi keeps every MCP tool unless an allowlist entry starts with `mcp__`. This one names no tool, so
    // MCP tools that the subagent's own extensions register are allowed only when its tools allow them.
    tools: [...spec.tools, "mcp__"],
    excludeTools: [...OWN_TOOLS],
    disabledBuiltinExtensions: [
      ...(host.builtins.codemode ? [] : ["codemode"]),
      ...(host.builtins.toolSearch ? [] : ["tool-search"]),
    ],
    projectTrusted: isProjectTrusted(host, spec.cwd),
  };
}

/** Inherit the parent's decision for the same directory, including aliases. Elsewhere,
 * a saved decision overrides the resource-based default.
 */
function isProjectTrusted(host: Host, cwd: string): boolean {
  if (cwd === host.cwd) return host.projectTrusted;
  try {
    if (realpathSync.native(cwd) === realpathSync.native(host.cwd)) return host.projectTrusted;
  } catch (error) {
    // A restored session's directory can disappear. Pi still looks up trust by the unresolved path.
    if (
      !(
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
    ) {
      throw error;
    }
  }
  return new ProjectTrustStore(getAgentDir()).get(cwd) ?? !hasTrustRequiringProjectResources(cwd);
}

/** The runtime a session opens with now; refused when its first run had another one. */
function resolveRuntime(host: Host, spec: SessionSpec): { config: RuntimeConfig; runtime: string } {
  const config = runtimeConfig(host, spec);
  const runtime = digest(config);
  if (spec.runtime !== undefined && spec.runtime !== runtime) {
    throw new SubagentError(
      "SESSION_UNAVAILABLE",
      `Subagent session ${spec.id} was created under settings that have changed since (built-in extensions or project trust); start a new session.`,
      { session: spec.id },
    );
  }
  return { config, runtime };
}

/** Refuse a session whose fixed settings no longer match the host, or whose saved history is gone. */
export function checkSession(host: Host, { state, spec }: SessionResource): void {
  if (spec.runtime !== undefined) resolveRuntime(host, spec);
  if (state === "cold") checkColdSession(spec);
}

/** Open a session: a new one on its first run, or its saved conversation after a restart. */
export async function openSession(host: Host, spec: SessionSpec): Promise<LiveSession> {
  const { config, runtime } = resolveRuntime(host, spec);
  const manager = openSessionManager(host, spec);
  const parentTools = new ParentTools(host.parent, spec.tools, manager);
  const session = await buildSession(host, spec, config, manager, parentTools);
  return spec.runtime === undefined
    ? {
        state: "pending",
        spec: { ...spec, file: session.sessionFile, runtime },
        session,
        parentTools,
      }
    : { state: "recorded", spec: { ...spec, runtime }, session, parentTools };
}

export function lostMemoryHistoryMessage({ id, file, runtime }: SessionSpec): string | undefined {
  if (!file && runtime !== undefined) {
    return `Subagent session ${id} cannot continue: its history lived only in memory. Omit the session field to start a new session.`;
  }
}

function checkColdSession(spec: SessionSpec): void {
  const historyError = lostMemoryHistoryMessage(spec);
  if (historyError)
    throw new SubagentError("SESSION_UNAVAILABLE", historyError, { session: spec.id });
  const { id, file } = spec;
  if (!file) return;
  let contents = "";
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    // A missing file has no matching session header.
  }
  const header = parseSessionEntries(contents).find(Boolean);
  if (header?.type === "session" && header.id === id) return;
  throw new SubagentError(
    "SESSION_UNAVAILABLE",
    `Subagent session ${id} cannot continue: its session file ${file} is missing or belongs to another session.`,
    { session: id },
  );
}

function openSessionManager(host: Host, spec: SessionSpec): SessionManager {
  checkColdSession(spec);
  if (spec.file) return SessionManager.open(spec.file);
  return host.parentSessionFile
    ? SessionManager.create(spec.cwd, host.parentSessionDir, {
        id: spec.id,
        parentSession: host.parentSessionFile,
      })
    : SessionManager.inMemory(spec.cwd, { id: spec.id });
}

async function buildSession(
  host: Host,
  spec: SessionSpec,
  config: RuntimeConfig,
  sessionManager: SessionManager,
  parentTools: ParentTools,
): Promise<AgentSession> {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(spec.cwd, agentDir, {
    projectTrusted: config.projectTrusted,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: spec.cwd,
    agentDir,
    settingsManager,
    appendSystemPromptOverride: (base) => (spec.role === undefined ? base : [...base, spec.role]),
    // Pi's own built-ins, so settings like `-builtin:codemode` still apply; ones the parent lacks stay off.
    // Pi's MCP is not one: the parent's MCP tools come through `parentTools`.
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      {
        name: "tool-search",
        factory: createToolSearchExtension(),
        builtin: true,
        replaceable: true,
      },
      parentTools.extension,
    ],
    disabledBuiltinExtensions: config.disabledBuiltinExtensions,
    skillsOverride: (base) => ({
      ...base,
      skills: base.skills.filter((skill) => skill.name !== WORKFLOW_SKILL),
    }),
    extensionsOverride: (base) => ({
      ...base,
      extensions: base.extensions.filter(
        (extension) => !host.excludedExtensions.includes(extension.sourceInfo.path),
      ),
    }),
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: spec.cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager,
    ...(spec.model && { model: resolveModel(host.modelRegistry, spec.model) }),
    ...(spec.thinking && { thinkingLevel: spec.thinking }),
    tools: config.tools,
    excludeTools: config.excludeTools,
  });
  try {
    session.setSessionName(spec.name);
    await session.bindExtensions({});
  } catch (error) {
    // The setup failure is the one to report; a failure to close the half-built session must not replace it.
    await closeSession(session).catch(() => undefined);
    throw error;
  }
  return session;
}

/** Run the extensions' shutdown, then dispose; `dispose()` alone does not. */
export async function closeSession(session: AgentSession): Promise<void> {
  const errors: string[] = [];
  const unsubscribe = session.extensionRunner.onError((error) =>
    errors.push(`${error.extensionPath}: ${error.error}`),
  );
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    unsubscribe();
    session.dispose();
  }
  if (errors.length > 0) throw new Error(`Subagent session shutdown failed: ${errors.join("; ")}`);
}
