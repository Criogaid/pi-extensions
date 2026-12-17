/**
 * The models the user lists for subagents in `subagent.json`, each with what it is good for, so the main agent
 * picks one per run by what the task needs. The user config is `~/.pi/agent/subagent.json`, the project config
 * the nearest `.pi/subagent.json` at or above the cwd. A project config loads only in a trusted project, and
 * its entry for a model replaces the user's. Files are read on every use, so an edit applies to the next turn.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { findNearestConfig } from "./agents.js";
import { SUBAGENT_TOOL, THINKING_LEVELS } from "./names.js";

const CONFIG_FILE = "subagent.json";

interface ModelChoice {
	/** `provider/id`. */
	ref: string;
	/** What the model is good for and when to use it, in the user's words. */
	description: string;
	/** The level a run of this model gets when neither the run nor its agent gives one. */
	thinking?: ThinkingLevel;
}

function userConfigFile(): string {
	return join(getAgentDir(), CONFIG_FILE);
}

/** The nearest `.pi/subagent.json` at or above `cwd`. */
function findProjectConfigFile(cwd: string): string | undefined {
	return findNearestConfig(cwd, CONFIG_FILE, "file");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A config's model list. A file that is not a valid config throws an error naming the field. */
function parseModelChoices(content: string, file: string): ModelChoice[] {
	let config: unknown;
	try {
		config = JSON.parse(content);
	} catch (error) {
		throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isObject(config)) throw new Error(`${file} must hold a JSON object.`);
	if (config.models === undefined) return [];
	if (!isObject(config.models)) throw new Error(`${file}: models must be an object keyed by "provider/id".`);
	return Object.entries(config.models).map(([ref, entry]) => {
		const field = `${file}: models["${ref}"]`;
		if (!/^[^/\s]+\/\S+$/.test(ref)) throw new Error(`${field}: the key must be a model as "provider/id".`);
		if (!isObject(entry)) throw new Error(`${field} must be an object.`);
		const { description, thinking } = entry;
		if (typeof description !== "string" || !description.trim()) {
			throw new Error(`${field}.description must say what the model is good for.`);
		}
		if (thinking !== undefined && !THINKING_LEVELS.includes(thinking as ThinkingLevel)) {
			throw new Error(`${field}.thinking "${thinking}" is not one of ${THINKING_LEVELS.join(", ")}.`);
		}
		return { ref, description: description.trim(), thinking: thinking as ThinkingLevel | undefined };
	});
}

function readFile(file: string | undefined): ModelChoice[] {
	return file && existsSync(file) ? parseModelChoices(readFileSync(file, "utf8"), file) : [];
}

/** Every model listed from `cwd`, by ref; a project entry replaces a user entry for the same model. */
export function readModelChoices(cwd: string, projectTrusted: boolean): ModelChoice[] {
	const choices = new Map(readFile(userConfigFile()).map((choice) => [choice.ref, choice]));
	if (projectTrusted) for (const choice of readFile(findProjectConfigFile(cwd))) choices.set(choice.ref, choice);
	return [...choices.values()];
}

/** The main agent's system prompt section listing the models; a model it cannot use now is marked so. */
export function modelsPrompt(choices: ModelChoice[], available: ReadonlySet<string>): string {
	const lines = choices.map((choice) => {
		const facts = [choice.thinking && `thinking ${choice.thinking}`, !available.has(choice.ref) && "unavailable now"]
			.filter(Boolean)
			.join(", ");
		return `- ${choice.ref}${facts ? ` (${facts})` : ""}: ${choice.description}`;
	});
	return [
		`Models the user set up for ${SUBAGENT_TOOL} runs, with what each is good for. For each new run, choose the one that fits what its task needs (how much it reads, how costly a wrong answer is, whether you wait for it) and give it as model. A model listed with a thinking level runs at that level unless the run or its agent gives one.`,
		...lines,
	].join("\n");
}
