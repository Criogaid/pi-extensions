import { VERSION } from "@earendil-works/pi-coding-agent";

/** The numbers of `major.minor.patch`; a prerelease or build suffix is ignored. */
function releaseOf(version: string): number[] {
  return version.split(/[-+]/, 1)[0].split(".").map(Number);
}

/** Stop loading on a Pi older than `minimum`, so an old host fails with a clear message instead of mid-call. */
export function requirePiVersion(plugin: string, minimum: string, version = VERSION): void {
  const actual = releaseOf(version);
  const required = releaseOf(minimum);
  const index = required.findIndex((part, i) => part !== actual[i]);
  // A host that reports no readable version compares as NaN and is let through.
  if (index >= 0 && actual[index] < required[index])
    throw new Error(`${plugin} requires Pi ${minimum} or later; this is Pi ${version}.`);
}
