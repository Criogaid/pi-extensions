import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

// Pi 1.3 的扩展别名会误改这些子路径，交给宿主的原生模块解析器加载。
const hostRequire = createRequire(join(getPackageDir(), "package.json"));
const packageJson = findPackageJSON(
  "@earendil-works/pi-ai",
  pathToFileURL(join(getPackageDir(), "package.json")),
);
if (!packageJson) throw new Error("无法找到 Pi 宿主的 pi-ai 模型校验定义");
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

// Pi 未公开导出配置预处理函数，集中复用宿主实现以保持格式一致。
export const {
  stripJsonComments,
}: { stripJsonComments(input: string): string } = hostRequire(
  join(getPackageDir(), "dist/utils/json.js"),
);
export const { stripBom }: { stripBom(input: string): string } = hostRequire(
  join(getPackageDir(), "dist/utils/text.js"),
);
