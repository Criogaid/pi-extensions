import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { posix } from "node:path";
import { pluginForPath, plugins } from "./plugins.ts";

const grepInputs = [
  "src/core/case-fold*.ts",
  "src/core/character-set*.ts",
  "src/core/regex.ts",
  "src/core/search*.ts",
  "src/pi/grep-candidates*.ts",
  "src/pi/grep-matrix.test.ts",
  "src/pi/rg-regex*.ts",
  "src/integration/grep-line-candidates.test.ts",
  "src/integration/grep-*matrix.test.ts",
  "src/integration/grep-prefilter-coverage.test.ts",
];

export function affected(paths: readonly string[]): { selected: readonly string[]; grep: boolean } {
  let grep = false;
  const selected = new Set<string>();
  for (const path of paths) {
    const plugin = pluginForPath(path);
    const relative = plugin ? path.slice(`packages/${plugin}/`.length) : path;
    // Changeset notes accompany single-package PRs. Nested skills and agents ship as runtime input.
    if (/^(?:docs\/|[^/]+\.md$)/i.test(relative) || /^\.changeset\/[^/]+\.md$/.test(path)) {
      continue;
    }
    if (!plugin) return { selected: plugins, grep: true };
    if (
      plugin === "pi-hashline-edit" &&
      grepInputs.some((glob) => posix.matchesGlob(relative, glob))
    ) {
      grep = true;
    }
    selected.add(plugin);
    // Code Map uses Hashline's anchor semantics without an npm dependency.
    if (plugin === "pi-hashline-edit") selected.add("pi-code-map");
  }
  return { selected: plugins.filter((plugin) => selected.has(plugin)), grep };
}

export interface CheckJob {
  readonly plugin: string;
  readonly os: string;
  readonly node: string;
}

export function checks(selected: readonly string[]): CheckJob[] {
  const include: CheckJob[] = [];
  for (const plugin of selected) {
    const add = (os: string, node = "24") => include.push({ plugin, os, node });
    add("ubuntu-24.04");
    if (["pi-codex-compaction", "pi-hashline-edit", "pi-subagents"].includes(plugin)) {
      add("windows-latest");
    }
    if (plugin === "pi-hashline-edit") {
      add("macos-latest");
      add("ubuntu-24.04", "26");
    }
    if (plugin === "pi-hashline-edit" || plugin === "pi-todos") add("ubuntu-24.04", "22.19.0");
    if (plugin === "pi-subagents") {
      add("ubuntu-24.04", "22");
      add("windows-latest", "22");
    }
  }
  return include;
}

function plan(base: string | undefined) {
  if (base && !/^0+$/.test(base)) {
    try {
      // HEAD is the merge result for PRs. Keep both paths of package moves.
      const diff = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"]);
      return affected(diff.toString().split("\0").filter(Boolean));
    } catch (error) {
      console.warn(
        "Base diff unavailable, checking all plugins.",
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { selected: plugins, grep: true };
}

if (import.meta.main) {
  const { selected, grep } = plan(process.env.BASE_SHA);
  appendFileSync(
    process.env.GITHUB_OUTPUT ?? "",
    `matrix=${JSON.stringify(checks(selected))}\ngrep=${grep}\n`,
  );
}
