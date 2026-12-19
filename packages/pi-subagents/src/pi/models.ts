/**
 * The models subagents can run on: references to Pi's models, and the choices the user set up.
 *
 * Choices are read on every use. The nearest trusted project config replaces whole user entries
 * for matching models, so edits apply to the next turn.
 */

import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { projectConfigDirs } from "./agents.ts";
import { SubagentError } from "./errors.ts";
import { pluginConfigPath, readPluginConfig } from "../generated/config.ts";
import { isThinkingLevel, SUBAGENT_TOOL, THINKING_LEVELS } from "./names.ts";

const PLUGIN = "pi-subagents";
const LEGACY_FILE = "subagent.json";

interface ModelChoice {
  /** `provider/id`. */
  ref: string;
  /** What the model is good for and when to use it, in the user's words. */
  description: string;
  /** The level a run of this model gets when neither the run nor its agent gives one. */
  thinking?: ThinkingLevel;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A config's model list. A file that is not a valid config throws an error naming the field. */
function parseModelChoices(config: unknown, file: string): ModelChoice[] {
  if (!isObject(config))
    throw new SubagentError("INVALID_CONFIG", `${file} must hold a JSON object.`);
  if (config.models === undefined) return [];
  if (!isObject(config.models)) {
    throw new SubagentError(
      "INVALID_CONFIG",
      `${file}: models must be an object keyed by "provider/id".`,
    );
  }
  return Object.entries(config.models).map(([ref, entry]) => {
    const field = `${file}: models["${ref}"]`;
    if (!/^[^/\s]+\/\S+$/.test(ref)) {
      throw new SubagentError(
        "INVALID_CONFIG",
        `${field}: the key must be a model as "provider/id".`,
      );
    }
    if (!isObject(entry)) throw new SubagentError("INVALID_CONFIG", `${field} must be an object.`);
    const { description, thinking } = entry;
    if (typeof description !== "string" || !description.trim()) {
      throw new SubagentError(
        "INVALID_CONFIG",
        `${field}.description must say what the model is good for.`,
      );
    }
    if (thinking !== undefined && !isThinkingLevel(thinking)) {
      throw new SubagentError(
        "INVALID_CONFIG",
        `${field}.thinking "${thinking}" is not one of ${THINKING_LEVELS.join(", ")}.`,
      );
    }
    return {
      ref,
      description: description.trim(),
      thinking,
    };
  });
}

function readChoices(baseDir: string): ModelChoice[] {
  try {
    return (
      readPluginConfig({
        baseDir,
        plugin: PLUGIN,
        legacyFile: resolve(baseDir, LEGACY_FILE),
        parse: parseModelChoices,
      }) ?? []
    );
  } catch (error) {
    if (error instanceof Error && !(error instanceof SubagentError)) {
      throw new SubagentError("INVALID_CONFIG", error.message, undefined, { cause: error });
    }
    throw error;
  }
}

/** Resolve the nearest project before choosing between the current and legacy file at that level. */
function projectChoices(cwd: string): ModelChoice[] {
  for (const dir of projectConfigDirs(cwd)) {
    for (const file of [pluginConfigPath(dir, PLUGIN), resolve(dir, LEGACY_FILE)]) {
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return readChoices(dir);
    }
  }
  return [];
}

/** Every model listed from `cwd`, by ref; a project entry replaces a user entry for the same model. */
export function readModelChoices(cwd: string, projectTrusted: boolean): ModelChoice[] {
  const choices = new Map(readChoices(getAgentDir()).map((choice) => [choice.ref, choice]));
  if (projectTrusted) for (const choice of projectChoices(cwd)) choices.set(choice.ref, choice);
  return [...choices.values()];
}

/** The main agent's system prompt section listing the models; a model it cannot use now is marked so. */
export function modelsPrompt(
  choices: readonly ModelChoice[],
  available: ReadonlySet<string>,
): string {
  const lines = choices.map((choice) => {
    const facts = [
      choice.thinking && `thinking ${choice.thinking}`,
      !available.has(choice.ref) && "unavailable now",
    ]
      .filter(Boolean)
      .join(", ");
    return `- ${choice.ref}${facts ? ` (${facts})` : ""}: ${choice.description}`;
  });
  return [
    `Models the user set up for ${SUBAGENT_TOOL} runs, with what each is good for. For each new run, choose the one that fits what its task needs (how much it reads, how costly a wrong answer is, whether you wait for it) and give it as model. A model listed with a thinking level runs at that level unless the run or its agent gives one.`,
    ...lines,
  ].join("\n");
}

export function modelRef(model: Model<Api>): string {
  return `${model.provider}/${model.id}`;
}

/** The one available model a `provider/id` names. Both parts may contain `/`, so two models can share one. */
export function modelByRef(registry: ModelRegistry, ref: string): Model<Api> {
  const [model, ...others] = registry.getAvailable().filter((m) => modelRef(m) === ref);
  if (!model) {
    throw new SubagentError("UNKNOWN_MODEL", `Unknown or unavailable model "${ref}".`, {
      model: ref,
    });
  }
  if (others.length > 0) {
    throw new SubagentError(
      "AMBIGUOUS_MODEL",
      `Model "${ref}" is ambiguous: ${others.length + 1} available models have this provider/id. Use another model.`,
      { model: ref },
    );
  }
  return model;
}

/** Find the model a user or agent asked for: `provider/id`, or a bare id that names exactly one available model. */
export function resolveModel(registry: ModelRegistry, name: string): Model<Api> {
  const refs = registry.getAvailable().map((m) => ({ id: m.id, ref: modelRef(m) }));
  const matches = refs.some(({ ref }) => ref === name) ? [] : refs.filter(({ id }) => id === name);
  if (matches.length > 1) {
    throw new SubagentError(
      "AMBIGUOUS_MODEL",
      `Model "${name}" is ambiguous: ${matches.map(({ ref }) => ref).join(", ")}. Use provider/id.`,
      { model: name },
    );
  }
  return modelByRef(registry, matches[0]?.ref ?? name);
}
