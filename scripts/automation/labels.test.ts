import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { issueLabels, pullRequestLabels } from "./labels.ts";
import { plugins } from "./plugins.ts";

test("renamed files label both sides, shared files and duplicates add nothing", () => {
  assert.deepEqual(
    pullRequestLabels([
      {
        filename: "packages/pi-subagents/src/index.ts",
        previous_filename: "packages/pi-todos/src/main.ts",
      },
      { filename: "packages/pi-todos/docs/overlay.md" },
      { filename: "packages/pi-other/src/x.ts" },
      { filename: "package.json" },
    ]),
    ["pkg: subagents", "pkg: todos"],
  );
});

test("form answers can only add known package labels", () => {
  const body =
    "### Plugin / 插件\r\n\r\npi-todos, pi-code-map, admin\r\n\r\n### Details\r\npi-subagents";
  assert.deepEqual(issueLabels(body), ["pkg: code-map", "pkg: todos"]);
  assert.deepEqual(issueLabels("pi-code-map"), []);
  assert.deepEqual(issueLabels("### Plugin / 插件\n\nMonorepo or unsure / 仓库整体或不确定"), []);
});

test("both issue forms and manual publication offer all supported plugins", () => {
  for (const file of [
    "ISSUE_TEMPLATE/bug.yml",
    "ISSUE_TEMPLATE/feature.yml",
    "workflows/publish.yml",
  ]) {
    const yaml = readFileSync(new URL(`../../.github/${file}`, import.meta.url), "utf8");
    assert.deepEqual(
      [...yaml.matchAll(/^ +- (pi-[\w-]+)\s*$/gm)].map((match) => match[1]),
      plugins,
    );
    if (file.startsWith("ISSUE_TEMPLATE")) {
      const match = yaml.match(/label: (.+)/);
      assert(match);
      const heading = match[1];
      assert.equal(issueLabels(`### ${heading}\n\n${plugins.join(", ")}`).length, plugins.length);
    }
  }
});
