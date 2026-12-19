import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { requirePiVersion } from "../generated/host-version.ts";

// These modules load before the extension's entry point runs, so an older Pi is reported here.
requirePiVersion("pi-model-catalog", "1.3.0");

// Use the host's native module resolver because Pi 1.3's extension aliases rewrite these subpaths incorrectly.
const hostRequire = createRequire(join(getPackageDir(), "package.json"));
const packageJson = findPackageJSON(
  "@earendil-works/pi-ai",
  pathToFileURL(join(getPackageDir(), "package.json")),
);
if (!packageJson) throw new Error("pi-model-catalog could not find the pi-ai package of this Pi.");
const schemaDir = join(dirname(packageJson), "dist/providers");
export const {
  ProviderCompatSchema,
}: typeof import("@earendil-works/pi-ai/providers/compat-schema") = hostRequire(
  join(schemaDir, "compat-schema.js"),
);
export const {
  MODEL_THINKING_LEVELS,
  ModelCostSchema,
  ModelInputLimitsSchema,
  ModelInputModalitySchema,
  ModelPromptCacheSchema,
  ThinkingLevelMapSchema,
}: typeof import("@earendil-works/pi-ai/providers/model-schema") = hostRequire(
  join(schemaDir, "model-schema.js"),
);

// Pi doesn't publicly export its config preprocessor. Reuse it here to keep the format consistent.
export const { stripJsonComments }: { stripJsonComments(input: string): string } = hostRequire(
  join(getPackageDir(), "dist/utils/json.js"),
);
export const { stripBom }: { stripBom(input: string): string } = hostRequire(
  join(getPackageDir(), "dist/utils/text.js"),
);
