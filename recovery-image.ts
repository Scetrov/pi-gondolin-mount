import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	buildAssets, getImageObjectDirectory, getImageStoreDirectory, importImageFromDirectory,
	loadAssetManifest, resolveImageSelector, setImageRef, validateBuildConfig, verifyAssets,
	type AssetManifest,
} from "@earendil-works/gondolin";

type Identity = { dev: bigint; ino: bigint };
type Shared = { kind: "shared"; selector: string; buildId: string };
type Custom = { kind: "custom"; identity: Identity };
export type RebuildTarget = (Shared | Custom) & {
	imageDir: string;
	manifest: AssetManifest;
	manifestText: string;
};

export function needsBuildContext(config: AssetManifest["config"]): boolean {
	return [config.init?.rootfsInit, config.init?.rootfsInitExtra, config.init?.initramfsInit,
		config.sandboxdPath, config.sandboxfsPath, config.sandboxsshPath, config.sandboxingressPath,
		...(config.postBuild?.copy ?? []).map(({ src }) => src),
	].some((file) => !!file && !path.isAbsolute(file));
}

function isWithin(parent: string, child: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

async function dedicatedImage(dir: string, manifest: AssetManifest): Promise<Identity> {
	if (process.platform !== "linux") throw new Error("Safe replacement of a custom directory requires Linux mount inspection.");
	if (await fs.realpath(dir) !== dir) throw new Error(`Image path traverses a symlink: ${dir}`);
	const stat = await fs.lstat(dir, { bigint: true });
	if (!stat.isDirectory() || dir === path.parse(dir).root) throw new Error(`Not a standalone image directory: ${dir}`);
	const mounts = await fs.readFile("/proc/self/mountinfo", "utf8");
	for (const line of mounts.trim().split("\n")) {
		const mount = line.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
		if (!mount) throw new Error("Could not inspect host mount points.");
		if (isWithin(dir, mount)) throw new Error(`Image directory contains or is a mount point: ${mount}`);
	}
	const files = new Set(["manifest.json", ...Object.values(manifest.assets)]);
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !files.delete(entry.name)) throw new Error(`Image directory contains an unexpected entry: ${entry.name}`);
	}
	if (files.size) throw new Error(`Image directory is missing assets: ${[...files].join(", ")}`);
	return { dev: stat.dev, ino: stat.ino };
}

function sameIdentity(a: Identity, b: Identity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

export async function getRebuildTarget(imageDir: string, explicitImage?: string): Promise<RebuildTarget> {
	const dir = path.resolve(imageDir);
	const manifestFile = path.join(dir, "manifest.json");
	if (!(await fs.lstat(manifestFile)).isFile()) throw new Error("Image manifest is not a regular file.");
	const manifestText = await fs.readFile(manifestFile, "utf8");
	const manifest = JSON.parse(manifestText) as AssetManifest;
	if (manifest?.version !== 1 || !manifest.assets || !validateBuildConfig(manifest.config) || manifest.config.distro !== "alpine") {
		throw new Error("Image has no supported Alpine build manifest.");
	}
	const base = { imageDir: dir, manifest, manifestText };
	if (explicitImage) {
		const store = path.resolve(getImageStoreDirectory());
		const realStore = await fs.realpath(store).catch((err) => {
			if (err?.code !== "ENOENT") throw err;
			return store;
		});
		if (path.resolve(explicitImage) !== dir || [store, realStore].some((root) => isWithin(root, dir) || isWithin(dir, root))) {
			throw new Error("Custom image is not a standalone build output directory.");
		}
		return { ...base, kind: "custom", identity: await dedicatedImage(dir, manifest) };
	}
	const selector = (process.env.GONDOLIN_DEFAULT_IMAGE ?? "alpine-base:latest").trim();
	const resolved = resolveImageSelector(selector, manifest.config.arch);
	if (resolved.source !== "ref" || resolved.arch !== manifest.config.arch || !resolved.buildId || resolved.buildId !== manifest.buildId ||
		path.resolve(resolved.assetDir) !== dir || path.resolve(getImageObjectDirectory(resolved.buildId)) !== dir) {
		throw new Error("The failed image is not the cached default for a named image reference.");
	}
	return { ...base, kind: "shared", selector: resolved.selector, buildId: resolved.buildId };
}

export async function hasElfKernel(file: string): Promise<boolean> {
	const handle = await fs.open(file, "r");
	try {
		const signature = Buffer.alloc(4);
		const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
		return bytesRead === signature.length && signature.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
	} finally {
		await handle.close();
	}
}

type RebuildOptions<T> = {
	configDir: string;
	requireElf: boolean;
	probe: (imageDir: string) => Promise<void>;
	activate: (imageDir: string) => Promise<T>;
	close: (instance: T) => Promise<void>;
	notify: (message: string) => void;
};

// Kept injectable so tests can exercise the transaction without building or booting a VM.
export async function rebuildImage<T>(target: RebuildTarget, options: RebuildOptions<T>, builder = buildAssets): Promise<T> {
	const { imageDir, manifest, manifestText } = target;
	const arch = manifest.config.arch;
	const parent = target.kind === "custom" ? path.dirname(imageDir) : os.tmpdir();
	const stage = await fs.mkdtemp(path.join(parent, ".gondolin-rebuild-"));
	const assets = path.join(stage, "assets");
	const backup = path.join(stage, "previous");
	const lock = path.join(parent, `.${path.basename(imageDir)}.gondolin-rebuild.lock`);
	let locked = false;
	let preserveStage = false;
	try {
		options.notify("Building Gondolin image (this can take several minutes)…");
		await builder(manifest.config, { outputDir: assets, configDir: options.configDir, verbose: false });
		const rebuilt = loadAssetManifest(assets);
		if (rebuilt?.config.arch !== arch || !verifyAssets(assets)) throw new Error("Rebuilt image failed verification.");
		if (options.requireElf && (!rebuilt.assets.krunKernel || !await hasElfKernel(path.join(assets, rebuilt.assets.krunKernel)))) {
			throw new Error("Rebuilt image does not have an ELF krun kernel.");
		}
		options.notify("Boot-testing rebuilt Gondolin image…");
		await options.probe(assets);
		if (target.kind === "shared") {
			const imported = importImageFromDirectory(assets);
			if (imported.buildId === target.buildId) throw new Error("Rebuild produced the same cached image.");
			// Boot the final object before changing the reference. Failure leaves the ref untouched.
			const instance = await options.activate(imported.assetDir);
			try {
				const current = resolveImageSelector(target.selector, arch);
				if (current.source !== "ref" || current.arch !== arch || current.buildId !== target.buildId) {
					throw new Error("Default image changed during the rebuild; the concurrent change was kept.");
				}
				setImageRef(target.selector, imported.buildId, arch);
			} catch (error) {
				await options.close(instance);
				throw error;
			}
			// Gondolin 0.15.0 cannot prove that other processes/checkpoints don't use an object by ID.
			options.notify(`Replaced ${target.selector} (${arch}). Retained the previous cached image at ${imageDir}; it may still be in use.`);
			return instance;
		}

		// Serialize replacement and rollback among extension instances targeting this directory.
		try {
			await fs.mkdir(lock, { mode: 0o700 });
			locked = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Image replacement is locked: ${lock}`);
			throw error;
		}
		const stagedIdentity = await dedicatedImage(assets, rebuilt);
		if (!sameIdentity(await dedicatedImage(imageDir, manifest), target.identity) ||
			await fs.readFile(path.join(imageDir, "manifest.json"), "utf8") !== manifestText) {
			throw new Error("Custom image changed during the rebuild; the concurrent change was kept.");
		}
		await fs.rename(imageDir, backup);
		let installed = false;
		let instance: T;
		try {
			await fs.rename(assets, imageDir);
			installed = true;
			instance = await options.activate(imageDir);
		} catch (error) {
			try {
				if (installed) {
					if (!sameIdentity(await fs.lstat(imageDir, { bigint: true }), stagedIdentity)) throw new Error("Target changed during rollback.");
					await fs.rename(imageDir, assets);
				} else {
					const exists = await fs.lstat(imageDir).then(() => true, (err) => {
						if (err?.code !== "ENOENT") throw err;
						return false;
					});
					if (exists) throw new Error("Target changed during rollback.");
				}
				await fs.rename(backup, imageDir);
			} catch (rollbackError) {
				preserveStage = true;
				throw new AggregateError([error, rollbackError], `Rebuild failed (${error}); rollback failed (${rollbackError}). Previous image retained at ${backup}.`);
			}
			throw error;
		}
		try {
			if (!sameIdentity(await dedicatedImage(backup, manifest), target.identity)) throw new Error("Backup changed.");
			await fs.rm(backup, { recursive: true });
		} catch (error) {
			preserveStage = true;
			options.notify(`Replacement booted, but previous files may remain at ${backup}: ${error}`);
		}
		return instance;
	} finally {
		if (locked) await fs.rmdir(lock).catch((error) => {
			options.notify(`Could not release image replacement lock ${lock}: ${error}`);
		});
		if (!preserveStage) await fs.rm(stage, { recursive: true, force: true }).catch((error) => {
			options.notify(`Could not remove rebuild staging directory ${stage}: ${error}`);
		});
	}
}
