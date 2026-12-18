import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Manifest, manifestFor, releaseInfo } from "./release.ts";

export interface PackedTarball {
  readonly filename: string;
  readonly name: string;
  readonly version: string;
  readonly files: readonly { readonly path: string }[];
}

// Secrets, dependencies, tests and test helpers never ship.
const UNEXPECTED =
  /(^|\/)(?:\.env(?:\..*)?|\.npmrc|node_modules|tests?|__tests__|testing|integration)(\/|$)|\.(test|spec|testing)\.[cm]?[jt]s$/;

export function verifyPack(pkg: Manifest, tarball: string, packed: readonly PackedTarball[]): void {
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
    assert(!UNEXPECTED.test(path), `Unexpected packed file: ${path}`);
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

/** Dry-run pack one workspace and verify its contents, as CI does for every plugin. */
export function checkPack(plugin: string): void {
  const pkg = manifestFor(plugin);
  // manifestFor accepts only known plugin names, so the command string needs no quoting.
  const output = execSync(
    `npm pack --workspace packages/${plugin} --dry-run --ignore-scripts --json`,
    { encoding: "utf8" },
  );
  verifyPack(pkg, `criogaid-${plugin}-${pkg.version}.tgz`, JSON.parse(output));
}

if (import.meta.main) {
  const [plugin] = process.argv.slice(2);
  if (plugin) {
    checkPack(plugin);
  } else {
    const { PLUGIN, DIST_TAG, RUNNER_TEMP } = process.env;
    const pkg = manifestFor(PLUGIN);
    const { tarball } = releaseInfo(PLUGIN, DIST_TAG, pkg);
    const packed = JSON.parse(readFileSync(join(RUNNER_TEMP ?? "", "pack.json"), "utf8"));
    verifyPack(pkg, tarball, packed);
  }
}
