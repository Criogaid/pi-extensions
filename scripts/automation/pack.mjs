import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { manifestFor, releaseInfo } from "./release.mjs";

export function verifyPack(pkg, tarball, packed) {
  assert.equal(packed.length, 1, "Expected exactly one npm tarball");
  const [entry] = packed;
  assert.equal(entry.filename, tarball);
  assert.equal(entry.name, pkg.name);
  assert.equal(entry.version, pkg.version);
  const files = new Set(entry.files.map(({ path }) => path));
  const required = ["package.json", "README.md", "LICENSE", "CHANGELOG.md", ...pkg.pi.extensions];
  if (pkg.main) required.push(pkg.main);
  for (const path of required) {
    assert(files.has(path.replace(/^\.\//, "")), `Missing packed file: ${path}`);
  }
  for (const path of files) {
    assert(
      !/(^|\/)(?:\.env(?:\..*)?|\.npmrc|node_modules|tests?|__tests__)(\/|$)|\.(test|spec)\.[cm]?[jt]s$/.test(
        path,
      ),
      `Unexpected packed file: ${path}`,
    );
  }
  for (const item of pkg.files) {
    if (item.startsWith("!")) continue;
    const path = item.replace(/\/$/, "");
    assert(
      files.has(path) || entry.files.some((file) => file.path.startsWith(`${path}/`)),
      `Missing files for package.json entry: ${item}`,
    );
  }
}

if (import.meta.main) {
  const { PLUGIN, DIST_TAG, RUNNER_TEMP } = process.env;
  const pkg = manifestFor(PLUGIN);
  const { tarball } = releaseInfo(PLUGIN, DIST_TAG, pkg);
  const packed = JSON.parse(readFileSync(join(RUNNER_TEMP, "pack.json"), "utf8"));
  verifyPack(pkg, tarball, packed);
}
