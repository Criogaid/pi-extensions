import { resolve } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { readPluginConfig } from "../generated/config.ts";
import { DEFAULT_HASH_LEN, HASH_LEN_MAX, HASH_LEN_MIN } from "../generated/line-hash.ts";

function isHashLen(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= HASH_LEN_MIN &&
    value <= HASH_LEN_MAX
  );
}

function readHashLen(baseDir: string): number | undefined {
  return readPluginConfig({
    baseDir,
    plugin: "pi-hashline-edit",
    legacyFile: resolve(baseDir, "settings.json"),
    legacyKey: "hashlineEdit",
    canMigrate: () => false,
    parse(value) {
      const len =
        value !== null && typeof value === "object" && "hashLen" in value
          ? value.hashLen
          : undefined;
      return isHashLen(len) ? len : DEFAULT_HASH_LEN;
    },
  });
}

export function resolveEffectiveHashLen(trustedCwd: string | undefined): number {
  const project = trustedCwd === undefined ? undefined : readHashLen(resolve(trustedCwd, ".pi"));
  return project ?? readHashLen(getAgentDir()) ?? DEFAULT_HASH_LEN;
}

export type HashLenOf = (ctx: ExtensionContext) => number;

/** Match Hashline's session snapshot, including when a headless session skips session_start. */
export function createHashLenReader(pi: ExtensionAPI): HashLenOf {
  const hashLenByCwd = new Map<string | undefined, number>();
  const hashLenOf = (ctx: ExtensionContext): number => {
    const key = ctx.isProjectTrusted() ? resolve(ctx.cwd) : undefined;
    const cached = hashLenByCwd.get(key);
    if (cached !== undefined) return cached;
    const hashLen = resolveEffectiveHashLen(key);
    hashLenByCwd.set(key, hashLen);
    return hashLen;
  };
  pi.on("session_start", (_event, ctx) => {
    hashLenByCwd.clear();
    hashLenOf(ctx);
  });
  return hashLenOf;
}
