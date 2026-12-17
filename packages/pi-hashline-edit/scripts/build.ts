import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { build, type BuildOptions } from "esbuild";

const options = {
  bundle: true,
  platform: "node",
  target: "node22.19",
  outdir: "dist",
} satisfies BuildOptions;

// Pi supplies these modules through its loader. ripgrep resolves its platform binary at runtime.
const imports = {
  agent: "@earendil-works/pi-coding-agent",
  ai: "@earendil-works/pi-ai",
  tui: "@earendil-works/pi-tui",
  typebox: "typebox",
  value: "typebox/value",
};

await build({
  ...options,
  entryPoints: ["src/pi/grep-worker.ts", "src/pi/replace-worker.ts"],
  format: "esm",
  outExtension: { ".js": ".mjs" },
});

// Keep the large bundle native. Each Pi load instantiates it with the host's own module
// identities and the installation URL, including when the package moves after packing.
await build({
  ...options,
  entryPoints: { tools: "src/pi/register.ts" },
  format: "iife",
  globalName: "tools",
  outExtension: { ".js": ".cjs" },
  external: [...Object.values(imports), "@vscode/ripgrep"],
  define: { "import.meta.url": "moduleURL" },
  banner: {
    js: `module.exports = (host, moduleURL) => {
  const require = id => host[id] ?? module.require(id);`,
  },
  footer: { js: "return tools;\n};" },
});

const modules = Object.entries(imports);
await writeFile(
  "dist/register.ts",
  [
    ...modules.map(([name, id]) => `import * as ${name} from "${id}";`),
    'import { createRequire } from "node:module";',
    "const load = createRequire(import.meta.url);",
    'const entry = load.resolve("./tools.cjs");',
    // A package update can replace the bundle in the same Pi process.
    "delete load.cache[entry];",
    "const instantiate = load(entry);",
    "export const { registerTools } = instantiate({",
    ...modules.map(([name, id]) => `  "${id}": ${name},`),
    "}, import.meta.url);",
    "",
  ].join("\n"),
);

await mkdir("dist/licenses", { recursive: true });
for (const [name, license] of Object.entries({
  diff: "diff/LICENSE",
  regexpp: "@eslint-community/regexpp/LICENSE",
  "pi-schema-typebox": "@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE",
})) {
  await copyFile(`../../node_modules/${license}`, `dist/licenses/${name}.txt`);
}
