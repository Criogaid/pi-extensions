import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

interface DriveMount {
  readonly drive: string;
  readonly directory: string;
}

export interface WslPaths {
  readonly distro: string;
  readonly mounts: readonly DriveMount[];
}

// Linux uses octal escapes for spaces, backslashes, and other characters in the mount table. Only include whole drives, skipping network shares and other 9p devices.
export function driveMounts(table: string): readonly DriveMount[] {
  const mounts: DriveMount[] = [];
  for (const match of table.matchAll(/^([A-Za-z]):\\134 (\S+) (?:9p|drvfs) /gm)) {
    const directory = match[2].replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
    mounts.push({ drive: match[1].toUpperCase(), directory });
  }
  return mounts.sort((a, b) => b.directory.length - a.directory.length);
}

export function detectWslPaths(): WslPaths | undefined {
  const { WSL_DISTRO_NAME: distro, WT_SESSION } = process.env;
  if (
    process.platform !== "linux" ||
    !WT_SESSION ||
    !distro ||
    /[\\/]/.test(distro) ||
    distro === "." ||
    distro === ".."
  ) {
    return undefined;
  }
  try {
    return { distro, mounts: driveMounts(readFileSync("/proc/self/mounts", "utf8")) };
  } catch {
    // Keep the Linux link if the mount point is unknown to avoid guessing the drive letter.
    return undefined;
  }
}

function windowsHref(path: string): string {
  // On Linux, Node's pathToFileURL can add an extra slash after the drive root.
  if (/^[a-z]:[\\/]$/i.test(path)) return "file:///" + path[0] + ":/";
  return pathToFileURL(path, { windows: true }).href;
}

export function wslFileTarget(path: string, wsl: WslPaths) {
  if (!path.startsWith("/")) {
    // win32.resolve already normalized the Windows path. Check the file at the corresponding Linux mount point.
    const mount = wsl.mounts.find(({ drive }) => drive === path[0].toUpperCase());
    return {
      localPath: mount && posix.join(mount.directory, path.slice(3).replaceAll("\\", "/")),
      href: windowsHref(path),
    };
  }

  const mount = wsl.mounts.find(
    ({ directory }) => path === directory || path.startsWith(directory + "/"),
  );
  const windowsPath = mount
    ? mount.drive + ":/" + path.slice(mount.directory.length + 1)
    : "//wsl.localhost/" + wsl.distro + path;
  return { localPath: path, href: windowsHref(windowsPath) };
}
