import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../packages/desktop/", import.meta.url));
const [version, destination = process.cwd()] = process.argv.slice(2);
const rune = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? "") || version === rune.version) {
	throw new Error("Pass a distinct, unpublished Electron version: npm run pack:desktop:electron -- <version> [output-directory]");
}

// Both hosts resolve the same export; stage a separate manifest without
// editing the default Rune workspace or trying to ship both entries at once.
const staged = await mkdtemp(join(tmpdir(), "oc-codex-desktop-electron-"));
try {
	const dist = join(source, "dist");
	const bundle = "gui-experimental.cjs";
	const entryFiles = (await readdir(dist)).filter((name) => name.startsWith("index."));
	await mkdir(join(staged, "dist"));
	await Promise.all([
		...[...entryFiles, bundle].map((name) => copyFile(join(dist, name), join(staged, "dist", name))),
		...["README.md", "LICENSE"].map((name) => copyFile(join(source, name), join(staged, name))),
	]);
	const { scripts: _scripts, devDependencies: _devDependencies, ...manifest } = rune;
	await writeFile(join(staged, "package.json"), JSON.stringify({
		...manifest,
		version,
		exports: { ...manifest.exports, "./gui-experimental": `./dist/${bundle}` },
		files: ["dist/", "README.md", "LICENSE"],
		publishConfig: { ...manifest.publishConfig, tag: "electron" },
	}, null, 2) + "\n");
	execFileSync(process.execPath, [process.env.npm_execpath, "pack", "--pack-destination", resolve(destination)], {
		cwd: staged,
		stdio: "inherit",
	});
} finally {
	await rm(staged, { recursive: true, force: true });
}
