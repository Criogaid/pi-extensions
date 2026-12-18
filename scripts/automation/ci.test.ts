import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { affected, checks } from "./ci.ts";
import { plugins } from "./plugins.ts";

test("automation covers all plugin directories", () => {
  const folders = readdirSync(new URL("../../packages/", import.meta.url));
  assert.deepEqual(plugins, folders.filter((name) => name.startsWith("pi-")).sort());
});

test("documentation skips checks, shipped Markdown and both sides of moves count", () => {
  assert.deepEqual(
    affected([
      "README.md",
      "packages/pi-hashline-edit/THIRD_PARTY_NOTICES.md",
      "packages/pi-todos/docs/overlay.md",
      "packages/pi-openai-ws/README.zh-CN.md",
    ]),
    {
      selected: [],
      grep: false,
    },
  );
  const move = ["packages/pi-subagents/skills/a/SKILL.md", "packages/pi-todos/src/store.ts"];
  assert.deepEqual(affected(move), { selected: ["pi-subagents", "pi-todos"], grep: false });
});

test("shared inputs run everything and Hashline changes include Code Map", () => {
  assert.deepEqual(affected(["package-lock.json"]), { selected: plugins, grep: true });
  const selected = ["pi-code-map", "pi-hashline-edit"];
  const hashline = (path: string) => affected([`packages/pi-hashline-edit/src/${path}`]);
  assert.deepEqual(hashline("pi/edit-tool.ts"), { selected, grep: false });
  for (const path of [
    "core/search.test.ts",
    "integration/grep-path-matrix.test.ts",
    "pi/grep-candidates.ts",
  ]) {
    assert.deepEqual(hashline(path), { selected, grep: true });
  }
  assert.deepEqual(
    affected(["packages/pi-code-map/src/index.ts", ".changeset/light-cats-wait.md"]).selected,
    ["pi-code-map"],
  );
});

test("CI retains the original platform and Node coverage", () => {
  const runs = (plugin: string) =>
    checks([plugin])
      .map(({ os, node }) => `${os}/${node}`)
      .sort();
  assert.deepEqual(runs("pi-hashline-edit"), [
    "macos-latest/24",
    "ubuntu-24.04/22.19.0",
    "ubuntu-24.04/24",
    "ubuntu-24.04/26",
    "windows-latest/24",
  ]);
  assert.deepEqual(runs("pi-codex-compaction"), ["ubuntu-24.04/24", "windows-latest/24"]);
  assert.deepEqual(runs("pi-subagents"), [
    "ubuntu-24.04/22",
    "ubuntu-24.04/24",
    "windows-latest/22",
    "windows-latest/24",
  ]);
  assert.deepEqual(runs("pi-todos"), ["ubuntu-24.04/22.19.0", "ubuntu-24.04/24"]);
});
