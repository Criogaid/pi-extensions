import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { plugins } from "./plugins.ts";

export interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly main?: string;
  readonly files: readonly string[];
  readonly keywords?: readonly string[];
  readonly publishConfig?: unknown;
  readonly repository?: { readonly url?: string; readonly directory?: string };
  readonly pi: { readonly extensions: readonly string[] };
}

export function manifestFor(plugin: string | undefined): Manifest {
  assert(plugin !== undefined && plugins.includes(plugin), "Select exactly one known plugin");
  return JSON.parse(readFileSync(`packages/${plugin}/package.json`, "utf8"));
}

export function releaseInfo(
  plugin: string | undefined,
  distTag: string | undefined,
  pkg: Manifest,
): { tag: string; tarball: string } {
  assert(plugin !== undefined && plugins.includes(plugin), "Select exactly one known plugin");
  assert(distTag !== undefined, "Missing npm distribution tag");
  assert.equal(pkg.name, `@criogaid/${plugin}`);
  assert(!pkg.private, "Expected a public package");
  assert.deepEqual(pkg.publishConfig, { access: "public" }, "Unexpected publish settings");
  assert.equal(pkg.repository?.url, "git+https://github.com/Criogaid/pi-extensions.git");
  assert.equal(pkg.repository?.directory, `packages/${plugin}`);
  assert(
    Array.isArray(pkg.keywords) && pkg.keywords.includes("pi-package"),
    "Missing pi-package keyword",
  );
  assert(Array.isArray(pkg.pi?.extensions) && pkg.pi.extensions.length, "Missing pi.extensions");
  assert(Array.isArray(pkg.files) && pkg.files.length, "Missing package files list");

  const { version } = pkg;
  assert(
    typeof version === "string" && semver.valid(version) === version,
    "Expected a canonical package version",
  );
  assert.match(distTag, /^[a-z0-9._-]+$/i, "Invalid npm distribution tag");
  assert(!semver.validRange(distTag) && !distTag.startsWith("-"), "Invalid npm distribution tag");
  if (semver.prerelease(version)) {
    assert.notEqual(distTag, "latest", "Choose a non-latest tag for a prerelease");
  }
  return { tag: `${plugin}@${version}`, tarball: `criogaid-${plugin}-${version}.tgz` };
}

export function releaseNotes(changelog: string, version: string): string {
  const sections = changelog.split(/^##\s+/m);
  for (const section of sections.slice(1)) {
    const [heading, ...lines] = section.split(/\r?\n/);
    const title = heading.split(" - ")[0].trim();
    if (title === version || title === `[${version}]`) {
      const notes = lines.join("\n").trim();
      assert(notes, `Empty changelog for ${version}`);
      return notes;
    }
  }
  throw new Error(`Missing changelog for ${version}`);
}

if (import.meta.main) {
  const { PLUGIN, DIST_TAG, GITHUB_OUTPUT, RUNNER_TEMP } = process.env;
  const pkg = manifestFor(PLUGIN);
  const { tag, tarball } = releaseInfo(PLUGIN, DIST_TAG, pkg);
  const changelog = readFileSync(`packages/${PLUGIN}/CHANGELOG.md`, "utf8");
  writeFileSync(join(RUNNER_TEMP ?? "", "notes.md"), releaseNotes(changelog, pkg.version));
  assert(!execFileSync("git", ["tag", "--list", tag]).length, `Tag ${tag} already exists`);
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}/${pkg.version}`,
  );
  assert.equal(
    response.status,
    404,
    `Expected an unpublished version, registry returned ${response.status}`,
  );
  appendFileSync(GITHUB_OUTPUT ?? "", `tag=${tag}\ntarball=${tarball}\n`);
}
