import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { plugins } from "./plugins.mjs";

export function manifestFor(plugin) {
  assert(plugins.includes(plugin), "Select exactly one known plugin");
  return JSON.parse(readFileSync(`packages/${plugin}/package.json`, "utf8"));
}

export function releaseInfo(plugin, distTag, pkg) {
  assert(plugins.includes(plugin), "Select exactly one known plugin");
  assert.equal(pkg.name, `@criogaid/${plugin}`);
  assert(!pkg.private, "Expected a public package");
  assert.deepEqual(pkg.publishConfig, { access: "public" }, "Unexpected publish settings");
  assert.equal(pkg.repository?.url, "git+https://github.com/Criogaid/pi-extensions.git");
  assert.equal(pkg.repository.directory, `packages/${plugin}`);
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

export function releaseNotes(changelog, version) {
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
  writeFileSync(join(RUNNER_TEMP, "notes.md"), releaseNotes(changelog, pkg.version));
  assert(!execFileSync("git", ["tag", "--list", tag]).length, `Tag ${tag} already exists`);
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}/${pkg.version}`,
  );
  assert.equal(
    response.status,
    404,
    `Expected an unpublished version, registry returned ${response.status}`,
  );
  appendFileSync(GITHUB_OUTPUT, `tag=${tag}\ntarball=${tarball}\n`);
}
