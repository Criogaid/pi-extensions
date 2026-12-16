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

// Linux 在挂载表中用八进制转义空格、反斜杠等字符。只取整盘挂载，跳过网络共享和其他 9p 设备。
export function driveMounts(table: string): readonly DriveMount[] {
	const mounts: DriveMount[] = [];
	for (const match of table.matchAll(/^([A-Za-z]):\\134 (\S+) (?:9p|drvfs) /gm)) {
		const directory = match[2].replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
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
		// 无法确定挂载点时保留原有的 Linux 链接，避免猜错盘符。
		return undefined;
	}
}

function windowsHref(path: string): string {
	// Linux 版 Node 的 pathToFileURL 在盘符根目录后可能多加一个斜杠。
	if (/^[a-z]:[\\/]$/i.test(path)) return "file:///" + path[0] + ":/";
	return pathToFileURL(path, { windows: true }).href;
}

export function wslFileTarget(path: string, wsl: WslPaths) {
	if (!path.startsWith("/")) {
		// Windows 路径已通过 win32.resolve 规范化。检查文件时用对应的 Linux 挂载点。
		const mount = wsl.mounts.find(({ drive }) => drive === path[0].toUpperCase());
		return {
			localPath: mount && posix.join(mount.directory, path.slice(3).replaceAll("\\", "/")),
			href: windowsHref(path),
		};
	}

	const mount = wsl.mounts.find(({ directory }) => path === directory || path.startsWith(directory + "/"));
	const windowsPath = mount
		? mount.drive + ":/" + path.slice(mount.directory.length + 1)
		: "//wsl.localhost/" + wsl.distro + path;
	return { localPath: path, href: windowsHref(windowsPath) };
}
