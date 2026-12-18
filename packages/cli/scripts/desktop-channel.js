import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const DESKTOP_PACKAGE_NAME = "@ads/oc-codex-multi-auth-desktop";
export const DESKTOP_CHANNELS = [DESKTOP_PACKAGE_NAME, `${DESKTOP_PACKAGE_NAME}@latest`, `${DESKTOP_PACKAGE_NAME}@electron`];

/** Only V2 has a known Desktop plugin ABI. Don't infer one for a new major. */
export function desktopChannel(version) {
	if (typeof version !== "string") return undefined;
	const match = /^v?2\.(0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version.trim());
	if (!match) return undefined;
	return Number(match[1]) < 6 ? "electron" : "latest";
}

function executableVersion(file, env) {
	// Rune prints `opencode-rune <version> (stable)`, the CLI just `<version>`.
	return probe(file, ["--version"], env)?.replace(/^opencode(?:-rune)?\s+/i, "").replace(/\s+\([^()]+\)$/, "");
}

function probe(file, args, env) {
	try {
		return execFileSync(file, args, {
			env, encoding: "utf8", timeout: 3000, maxBuffer: 4096, windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
}

function bundledVersion(path) {
	try {
		const stat = statSync(path);
		if (stat.isFile() && stat.size < 1024) return readFileSync(path, "utf8").trim();
	} catch {
		// Not every Desktop build bundles a CLI.
	}
	return undefined;
}

/** Prefer the installed Desktop to an independently updated CLI on PATH. Never
 * start an Electron GUI to probe it: only Rune implements --version. */
export function detectDesktopVersion({ env, homeDir, platform = process.platform }) {
	if (platform === "darwin") {
		for (const root of [join(homeDir, "Applications"), "/Applications"]) {
			const contents = join(root, "OpenCode.app", "Contents");
			const plist = join(contents, "Info.plist");
			if (existsSync(plist)) {
				return probe("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], env)
					?? bundledVersion(join(contents, "Resources", "opencode-cli.version"));
			}
		}
	} else if (platform === "win32") {
		const programs = join(env.LOCALAPPDATA || join(homeDir, "AppData", "Local"), "Programs");
		// The stable Rune installer keeps Electron's app-ID folder on upgrade.
		const apps = [join(programs, "ai.opencode.desktop"), join(programs, "OpenCode")];
		if (env.ProgramFiles) apps.push(join(env.ProgramFiles, "ai.opencode.desktop"), join(env.ProgramFiles, "OpenCode"));
		for (const app of apps.filter(isAbsolute)) {
			const rune = join(app, "opencode-desktop.exe");
			if (existsSync(rune)) return executableVersion(rune, env);
			const electron = bundledVersion(join(app, "resources", "opencode-cli.version"));
			if (electron) return electron;
		}
	} else if (platform === "linux") {
		const bundled = bundledVersion("/usr/share/opencode/opencode-cli.version")
			?? bundledVersion("/opt/OpenCode/resources/opencode-cli.version");
		if (bundled) return bundled;
	}

	// Ignore cwd-relative PATH entries, and don't inherit a different PATH
	// when the caller explicitly supplied an isolated environment.
	for (const dir of (env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
		const file = join(dir, platform === "win32" ? "opencode.exe" : "opencode");
		if (!existsSync(file)) continue;
		return executableVersion(file, env);
	}
	return undefined;
}
