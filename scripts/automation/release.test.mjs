import assert from "node:assert/strict";
import test from "node:test";
import { verifyPack } from "./pack.mjs";
import { plugins } from "./plugins.mjs";
import { manifestFor, releaseInfo, releaseNotes } from "./release.mjs";

const plugin = "pi-file-links";
const pkg = {
  ...manifestFor(plugin),
  version: "1.2.3",
  pi: { extensions: ["./src/index.ts"] },
  files: ["src/"],
};
const tarball = "criogaid-pi-file-links-1.2.3.tgz";

test("each selected plugin resolves to its own public package and release tag", () => {
  for (const name of plugins) {
    const manifest = manifestFor(name);
    const result = releaseInfo(name, "next", manifest);
    assert.equal(result.tag, `${name}@${manifest.version}`);
    assert.equal(result.tarball, `criogaid-${name}-${manifest.version}.tgz`);
  }
  assert.throws(() => manifestFor("../pi-file-links"));
  assert.throws(() => manifestFor("pi-file-links,pi-todos"));
});

test("release rejects package mismatches, invalid versions and unsafe tags", () => {
  for (const change of [
    { name: "@criogaid/pi-todos" },
    { private: true },
    { repository: { ...pkg.repository, directory: "packages/pi-todos" } },
    { publishConfig: { access: "public", registry: "https://example.org" } },
    { version: null },
    { version: "01.1.0" },
    { version: "v1.0.0" },
    { version: "1.2.3-beta.1" },
  ]) {
    assert.throws(() => releaseInfo(plugin, "latest", { ...pkg, ...change }));
  }
  for (const tag of ["", "v1", "1.x", "--help", "next\nother=val", "foo/bar"]) {
    assert.throws(() => releaseInfo(plugin, tag, pkg));
  }
  const beta = releaseInfo(plugin, "beta", { ...pkg, version: "1.2.3-beta.1" });
  assert.equal(beta.tag, "pi-file-links@1.2.3-beta.1");
});

test("release notes include only the selected version and support existing dated entries", () => {
  const log =
    "# Plugin\n\n## 1.2.3\n\n### Patch Changes\n\n- Fix\n\n## [1.2.2] - 2026-01-02\n\n- Old";
  assert.equal(releaseNotes(log, "1.2.3"), "### Patch Changes\n\n- Fix");
  assert.equal(releaseNotes(log, "1.2.2"), "- Old");
  assert.throws(() => releaseNotes(log, "1.2"));
  assert.throws(() => releaseNotes("## 1.2.3\n\n", "1.2.3"));
});

test("only one matching archive with its entrypoint and no test files may ship", () => {
  const files = ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "src/index.ts"].map(
    (path) => ({ path }),
  );
  const entry = { filename: tarball, name: pkg.name, version: pkg.version, files };
  verifyPack(pkg, tarball, [entry]);
  for (const packed of [
    [entry, entry],
    [{ ...entry, version: "2.0.0" }],
    [{ ...entry, files: files.slice(0, -1) }],
    [{ ...entry, files: [...files, { path: "src/index.test.ts" }] }],
    [{ ...entry, files: [...files, { path: ".env" }] }],
  ]) {
    assert.throws(() => verifyPack(pkg, tarball, packed));
  }
});
