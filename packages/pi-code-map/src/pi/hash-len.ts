import { resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_HASH_LEN, isHashLen } from "../core/hash.ts";
import { readPluginConfig } from "../generated/config.ts";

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
