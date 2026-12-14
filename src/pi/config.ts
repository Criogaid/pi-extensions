/**
 * Config loading: project `.pi/settings.json` replaces global, and each setting
 * that is missing or invalid falls back to its schema default. Config field
 * `hashlineEdit` (drop the `pi-` prefix, camelCase).
 *
 * @module pi-hashline-edit/pi
 */

import { DEFAULT_MAX_LINES, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { HASH_LEN_MAX, HASH_LEN_MIN } from "../core/hash.ts";
import { GREP_CONTEXT_RANGE, integerRange, POSITIVE_SAFE_INTEGER } from "./schema.ts";
import { MAX_CONTENT_KIB, type OutputBudgetProvider } from "./budgets.ts";

function integerSetting(
  range: ReturnType<typeof integerRange>,
  value: number,
  description: string,
) {
  return Type.Number({ ...range, default: value, description });
}

// The floor exceeds measured worker startup+handshake on slower Windows hosts.
const regexTimeoutSetting = integerSetting(
  integerRange(3_000, 300_000),
  5_000,
  "Time limit for one isolated regex evaluation, in milliseconds.",
);

/** Settings schema: the single source of setting types, bounds, and defaults. */
const configSchema = Type.Object({
  enabled: Type.Boolean({
    default: true,
    description:
      "Master switch: when false the extension registers no tools; Pi's built-ins remain.",
  }),
  actionFusion: Type.Boolean({
    default: true,
    description: "Expose optional then_run commands after edit/replace/write.",
  }),
  hashLen: integerSetting(
    integerRange(HASH_LEN_MIN, HASH_LEN_MAX),
    4,
    "Line hash length shared by every anchored tool.",
  ),
  shiftRadius: integerSetting(
    integerRange(0, 100),
    15,
    "First-pass ±line radius before full-file recovery; 0 disables recovery.",
  ),
  read: Type.Object({
    defaultLimit: integerSetting(
      POSITIVE_SAFE_INTEGER,
      DEFAULT_MAX_LINES,
      "Lines returned when limit is omitted.",
    ),
    maxKiB: Type.Optional(
      Type.Number({
        ...integerRange(1, MAX_CONTENT_KIB),
        description:
          "Explicit anchored-text byte cap in KiB; omitted uses the selected model capacity.",
      }),
    ),
  }),
  grep: Type.Object({
    defaultLimit: integerSetting(
      POSITIVE_SAFE_INTEGER,
      100,
      "Matching lines returned when limit is omitted.",
    ),
    defaultContext: integerSetting(
      GREP_CONTEXT_RANGE,
      0,
      "Context lines shown when context is omitted.",
    ),
    regexTimeoutMs: regexTimeoutSetting,
  }),
  replace: Type.Object({
    regexTimeoutMs: regexTimeoutSetting,
  }),
});

export type HashlineEditConfig = Static<typeof configSchema>;

/** What a tool captures at registration and keeps for its lifetime. */
export interface ToolEnvironment {
  readonly cwd: string;
  readonly config: HashlineEditConfig;
  readonly budgets: OutputBudgetProvider;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Keep each valid leaf; replace a missing or invalid leaf with its default. */
function resolveSetting<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (Type.IsObject(schema)) {
    const source = asRecord(value);
    return Object.fromEntries(
      Object.entries(schema.properties).map(([key, property]) => [
        key,
        resolveSetting(property, source[key]),
      ]),
    ) as Static<T>;
  }
  return (
    Value.Check(schema, value) ? value : Type.IsOptional(schema) ? undefined : Value.Create(schema)
  ) as Static<T>;
}

/** Pi settings permit a leading UTF-8 BOM. TextDecoder consumes it before JSON parsing. */
function readSettings(filePath: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(new TextDecoder().decode(readFileSync(filePath))));
  } catch {
    // A missing, unreadable or malformed settings file contributes no settings.
    return {};
  }
}

/**
 * A trusted project's hashlineEdit group replaces the global group wholesale.
 * Without a trusted project path, only global settings are read.
 */
export function loadConfig(trustedCwd: string | undefined): HashlineEditConfig {
  const globalSettings = readSettings(path.join(getAgentDir(), "settings.json"));
  const projectSettings =
    trustedCwd === undefined ? {} : readSettings(path.join(trustedCwd, ".pi", "settings.json"));
  // Any project value replaces the global one, even null or an invalid value, which yields defaults.
  const settings = Object.hasOwn(projectSettings, "hashlineEdit")
    ? projectSettings
    : globalSettings;
  return resolveSetting(configSchema, settings.hashlineEdit);
}
