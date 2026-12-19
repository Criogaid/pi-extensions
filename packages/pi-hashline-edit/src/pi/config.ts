/**
 * A trusted project's config replaces global settings. Missing or invalid
 * fields use their schema defaults.
 *
 * @module pi-hashline-edit/pi
 */

import { DEFAULT_MAX_LINES, getAgentDir } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { readPluginConfig } from "../generated/config.ts";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { DEFAULT_HASH_LEN, HASH_LEN_MAX, HASH_LEN_MIN } from "../generated/line-hash.ts";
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
    DEFAULT_HASH_LEN,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Keep each valid leaf; replace a missing or invalid leaf with its default. */
function resolveSetting<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (Type.IsObject(schema)) {
    const source = isRecord(value) ? value : {};
    return Object.fromEntries(
      Object.entries(schema.properties).map(([key, property]) => [
        key,
        resolveSetting(property, source[key]),
      ]),
      // Each property was resolved against its own schema, so the object matches the object schema.
    ) as Static<T>;
  }
  // Value.Check passed, or the value is the schema's default or an absent optional.
  return (
    Value.Check(schema, value) ? value : Type.IsOptional(schema) ? undefined : Value.Create(schema)
  ) as Static<T>;
}

/** Only migrate known settings whose supplied leaves all pass the runtime schema. */
function validPartial(schema: TSchema, value: unknown): boolean {
  if (!Type.IsObject(schema)) return Value.Check(schema, value);
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([key, field]) =>
      Object.hasOwn(schema.properties, key) && validPartial(schema.properties[key], field),
  );
}

function readConfig(baseDir: string): HashlineEditConfig | undefined {
  return readPluginConfig({
    baseDir,
    plugin: "pi-hashline-edit",
    legacyFile: path.resolve(baseDir, "settings.json"),
    legacyKey: "hashlineEdit",
    parse: (value) => resolveSetting(configSchema, value),
    canMigrate: (value) => validPartial(configSchema, value),
  });
}

export function loadConfig(trustedCwd: string | undefined): HashlineEditConfig {
  // Even a null or malformed project value selects defaults instead of global settings.
  const project =
    trustedCwd === undefined ? undefined : readConfig(path.resolve(trustedCwd, ".pi"));
  return project ?? readConfig(getAgentDir()) ?? resolveSetting(configSchema, undefined);
}
