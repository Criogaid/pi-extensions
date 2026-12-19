import { randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";

interface ConfigSource<T> {
  readonly baseDir: string;
  readonly plugin: string;
  readonly legacyFile: string;
  readonly legacyKey?: string;
  readonly parse: (value: unknown, file: string) => T;
  /** A tolerant reader can still use partially valid data without deleting its source. */
  readonly canMigrate?: (value: unknown) => boolean;
}

export function pluginConfigPath(baseDir: string, plugin: string): string {
  return join(baseDir, "extensions", plugin, "config.json");
}

function read(file: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function decode(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(`${file} is not valid JSON`, { cause });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function publish(file: string, value: unknown, replace: boolean): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    // A new config created concurrently by the user must never be overwritten.
    if (replace) renameSync(temp, file);
    else linkSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Only pass a project base directory after Pi has established project trust. */
export function readPluginConfig<T>(source: ConfigSource<T>): T | undefined {
  const { baseDir, plugin, legacyFile, legacyKey, parse, canMigrate } = source;
  const file = pluginConfigPath(baseDir, plugin);
  const current = read(file);
  const raw = current === undefined ? undefined : decode(current, file);
  const selected = raw === undefined ? undefined : parse(raw, file);
  if (raw !== undefined && canMigrate && !canMigrate(raw)) return selected;

  let old: string | undefined;
  let document: unknown;
  try {
    // XDG_CONFIG_HOME can point directly at Pi's extensions directory. Never unlink
    // the active config via an equivalent legacy path or a directory junction.
    if (current !== undefined) {
      const legacy = statSync(legacyFile, { throwIfNoEntry: false, bigint: true });
      if (!legacy) return selected;
      const target = statSync(file, { bigint: true });
      if (legacy.dev === target.dev && legacy.ino === target.ino) return selected;
    }
    old = read(legacyFile);
    if (old === undefined) return selected;
    // A validated replacement supersedes even a damaged standalone legacy file.
    // A shared settings file still needs parsing to preserve every unrelated key.
    if (current === undefined || legacyKey !== undefined) document = decode(old, legacyFile);
  } catch (error) {
    // Without a replacement, the unreadable file is the user's configuration.
    if (current === undefined) throw error;
    console.warn(
      `${plugin} could not remove the old settings from ${legacyFile}. The file was left unchanged.`,
      error,
    );
    return selected;
  }
  let previous = document;
  if (legacyKey !== undefined) {
    if (!isRecord(document) || !Object.hasOwn(document, legacyKey)) return selected;
    previous = document[legacyKey];
  }
  const value = raw === undefined ? previous : raw;
  const result = raw === undefined ? parse(previous, legacyFile) : selected;
  if (canMigrate && !canMigrate(value)) return result;

  // Pi also locks settings.json with proper-lockfile. Recheck the source after acquiring it
  // so a concurrent settings change never gets replaced by our earlier snapshot.
  try {
    if (!lstatSync(legacyFile).isFile()) return result;
    const unlock = lockfile.lockSync(legacyFile, { realpath: false });
    try {
      if (read(legacyFile) !== old) return result;
      if (current === undefined) {
        mkdirSync(dirname(file), { recursive: true });
        publish(file, value, false);
      }
      const saved = read(file);
      if (saved === undefined || !isDeepStrictEqual(decode(saved, file), value)) {
        throw new Error(`Could not verify the new configuration in ${file}`);
      }
      if (legacyKey === undefined) {
        rmSync(legacyFile);
      } else if (isRecord(document)) {
        delete document[legacyKey];
        publish(legacyFile, document, true);
      }
    } finally {
      unlock();
    }
  } catch (error) {
    // A busy or read-only directory should not disable a working plugin. Retry next load.
    console.warn(
      `${plugin} could not finish migrating its settings. The original configuration was kept.`,
      error,
    );
  }
  return result;
}
