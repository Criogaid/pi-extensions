import { resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPluginConfig } from "../generated/config.ts";
import {
  DEFAULT_MAX_DIFF_CHARS,
  DEFAULT_MAX_GREP_CHARS,
  DEFAULT_MAX_LINE_CHARS,
} from "../core/shell-distill.ts";
import { isRecord } from "./tool-content.ts";

export interface ShellDistillConfig {
  readonly enabled: boolean;
  readonly unwrapCodemode: boolean;
  readonly maxDiffChars: number;
  readonly maxGrepChars: number;
  readonly maxLineChars: number;
  readonly maxCodemodeChars: number;
  readonly spillDir?: string;
}

export const DEFAULT_CONFIG: ShellDistillConfig = {
  enabled: true,
  unwrapCodemode: true,
  maxDiffChars: DEFAULT_MAX_DIFF_CHARS,
  maxGrepChars: DEFAULT_MAX_GREP_CHARS,
  maxLineChars: DEFAULT_MAX_LINE_CHARS,
  maxCodemodeChars: 38_000,
};

function positiveInt(val: unknown, fallback: number, min = 512): number {
  return typeof val === "number" && Number.isFinite(val) && val >= min ? Math.floor(val) : fallback;
}

function parseSettings(cfg: unknown): Partial<ShellDistillConfig> {
  // An explicit project value, even null, replaces global settings wholesale.
  if (!isRecord(cfg)) return {};
  return {
    ...(typeof cfg.enabled === "boolean" ? { enabled: cfg.enabled } : {}),
    ...(typeof cfg.unwrapCodemode === "boolean" ? { unwrapCodemode: cfg.unwrapCodemode } : {}),
    ...(cfg.maxDiffChars !== undefined
      ? { maxDiffChars: positiveInt(cfg.maxDiffChars, DEFAULT_CONFIG.maxDiffChars) }
      : {}),
    ...(cfg.maxGrepChars !== undefined
      ? { maxGrepChars: positiveInt(cfg.maxGrepChars, DEFAULT_CONFIG.maxGrepChars) }
      : {}),
    ...(cfg.maxLineChars !== undefined
      ? { maxLineChars: positiveInt(cfg.maxLineChars, DEFAULT_CONFIG.maxLineChars) }
      : {}),
    ...(cfg.maxCodemodeChars !== undefined
      ? {
          maxCodemodeChars: positiveInt(
            cfg.maxCodemodeChars,
            DEFAULT_CONFIG.maxCodemodeChars,
            2_000,
          ),
        }
      : {}),
  };
}

function readConfig(baseDir: string): Partial<ShellDistillConfig> | undefined {
  return readPluginConfig({
    baseDir,
    plugin: "pi-shell-distill",
    legacyFile: resolve(baseDir, "settings.json"),
    legacyKey: "shellDistill",
    parse: parseSettings,
    canMigrate(value) {
      if (!isRecord(value)) return false;
      // Keep legacy settings if parsing would drop, default or round any field.
      const parsed: Record<string, unknown> = parseSettings(value);
      return Object.entries(value).every(
        ([key, field]) => Object.hasOwn(parsed, key) && parsed[key] === field,
      );
    },
  });
}

export function loadSettingsConfig(trustedCwd?: string): Partial<ShellDistillConfig> {
  const project = trustedCwd ? readConfig(resolve(trustedCwd, ".pi")) : undefined;
  return project ?? readConfig(getAgentDir()) ?? {};
}
