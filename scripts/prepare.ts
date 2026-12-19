// npm tarballs must work on their own, without another published runtime package.
import { copyFileSync, mkdirSync } from "node:fs";

/** The shared modules each package imports from its `src/generated/` copy. */
const SHARED_MODULES: Readonly<Record<string, readonly string[]>> = {
  "pi-code-map": ["budgets.ts", "config.ts", "host-version.ts", "line-hash.ts", "terminal-text.ts"],
  "pi-codex-compaction": ["host-version.ts", "terminal-text.ts"],
  "pi-file-links": ["host-version.ts"],
  "pi-hashline-edit": [
    "budgets.ts",
    "config.ts",
    "host-version.ts",
    "line-hash.ts",
    "terminal-text.ts",
  ],
  "pi-model-catalog": ["config.ts", "host-version.ts"],
  "pi-shell-distill": ["config.ts", "host-version.ts"],
  "pi-subagents": ["budgets.ts", "config.ts", "errors.ts", "host-version.ts", "terminal-text.ts"],
  "pi-todos": ["budgets.ts", "config.ts", "errors.ts", "host-version.ts", "terminal-text.ts"],
};

for (const [name, modules] of Object.entries(SHARED_MODULES)) {
  const dir = new URL(`../packages/${name}/src/generated/`, import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const file of modules) {
    copyFileSync(new URL(`../shared/${file}`, import.meta.url), new URL(file, dir));
  }
}
