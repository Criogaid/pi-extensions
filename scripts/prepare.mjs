// npm tarballs must work on their own, without another published runtime package.
import { copyFileSync, mkdirSync } from "node:fs";

for (const name of [
  "pi-code-map",
  "pi-hashline-edit",
  "pi-model-catalog",
  "pi-shell-distill",
  "pi-subagents",
  "pi-todos",
]) {
  const dir = new URL(`../packages/${name}/src/generated/`, import.meta.url);
  mkdirSync(dir, { recursive: true });
  copyFileSync(new URL("../shared/config.ts", import.meta.url), new URL("config.ts", dir));
}
