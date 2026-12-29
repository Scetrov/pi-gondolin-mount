import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { importImageFromDirectory, listImageRefs, resolveImageSelector, setImageRef,
	type AssetManifest, type BuildOptions } from "@earendil-works/gondolin";
import { getRebuildTarget, needsBuildContext, rebuildImage } from "../recovery-image.ts";

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
async function fixture(dir: string, value: string, arch: "x86_64" | "aarch64" = "x86_64", elf = true) {
	await fs.mkdir(dir, { recursive: true });
	const kernel = elf ? Buffer.from(`\x7fELF${value}`) : Buffer.from(value);
	const manifest: AssetManifest = {
		version: 1, buildId: randomUUID(), buildTime: new Date().toISOString(), config: { arch, distro: "alpine" },
		assets: { kernel: "kernel", initramfs: "initrd", rootfs: "rootfs", krunKernel: "krun" },
		checksums: { kernel: digest(value), initramfs: digest(value), rootfs: digest(value), krunKernel: digest(kernel) },
	};
	const manifestPath = path.join(dir, "manifest.json");
	await Promise.all([
		...(["kernel", "initrd", "rootfs"] as const).map((name) => fs.writeFile(path.join(dir, name), value)),
		fs.writeFile(path.join(dir, "krun"), kernel), fs.writeFile(manifestPath, JSON.stringify(manifest)),
	]);
	return { outputDir: dir, manifestPath, manifest };
}
async function temp(t: TestContext) {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gondolin-recovery-test-")));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}
const builder = (_: unknown, { outputDir }: BuildOptions) => fixture(outputDir, "rebuilt");
const options = (configDir: string) => ({
	configDir, requireElf: true, probe: async (_: string) => {}, activate: async (dir: string) => dir,
	close: async (_: string) => {}, notify: (_: string) => {},
});
const rootfs = (dir: string) => fs.readFile(path.join(dir, "rootfs"), "utf8");

test("asks for original context only for relative paths", () => {
	assert(!needsBuildContext({ arch: "x86_64", distro: "alpine", init: { rootfsInit: "/some/init" } }));
	assert(needsBuildContext({ arch: "x86_64", distro: "alpine", postBuild: { copy: [{ src: "files", dest: "/files" }] } }));
});

test("custom replacement probes a staged image, boots the final path, and removes the old directory", { skip: process.platform !== "linux" }, async (t) => {
	const dir = await temp(t);
	const live = path.join(dir, "live");
	await fixture(live, "old");
	const target = await getRebuildTarget(live, live);
	const started = await rebuildImage(target, {
		...options(dir),
		probe: async (stage) => {
			assert.notEqual(stage, live);
			assert.equal(await rootfs(live), "old");
			assert.equal(await rootfs(stage), "rebuilt");
		},
		activate: async (final) => {
			assert.equal(final, live);
			assert.equal(await rootfs(final), "rebuilt");
			return final;
		},
	}, builder);
	assert.equal(started, live);
	assert.deepEqual(await fs.readdir(dir), ["live"]);
});

test("failed build, verification, probe and final boot leave a custom image unchanged", { skip: process.platform !== "linux" }, async (t) => {
	const dir = await temp(t);
	const live = path.join(dir, "live");
	await fixture(live, "old");
	const target = await getRebuildTarget(live, live);
	await assert.rejects(rebuildImage(target, options(dir), async () => { throw Error("build failed"); }), /build failed/);
	await assert.rejects(rebuildImage(target, options(dir), async (_, { outputDir }) => {
		const result = await fixture(outputDir, "bad checksum");
		await fs.writeFile(path.join(outputDir, "rootfs"), "unverified");
		return result;
	}), /failed verification/);
	await assert.rejects(rebuildImage(target, options(dir), (_, { outputDir }) => fixture(outputDir, "raw", "x86_64", false)), /ELF/);
	await assert.rejects(rebuildImage(target, { ...options(dir), probe: async () => { throw Error("probe failed"); } }, builder), /probe failed/);
	await assert.rejects(rebuildImage(target, { ...options(dir), activate: async () => { throw Error("final boot failed"); } }, builder), /final boot failed/);
	assert.equal(await rootfs(live), "old");
	assert.deepEqual(await fs.readdir(dir), ["live"]);
});

test("unsafe custom directories are refused and changes during staging are not overwritten", { skip: process.platform !== "linux" }, async (t) => {
	const dir = await temp(t);
	const live = path.join(dir, "live");
	await fixture(live, "old");
	const alias = path.join(dir, "alias");
	await fs.symlink(live, alias);
	await assert.rejects(getRebuildTarget(alias, alias), /symlink/);
	await fs.writeFile(path.join(live, "notes"), "must keep");
	await assert.rejects(getRebuildTarget(live, live), /unexpected entry/);
	await fs.unlink(path.join(live, "notes"));
	const target = await getRebuildTarget(live, live);
	await assert.rejects(rebuildImage(target, {
		...options(dir), probe: async () => { await fixture(live, "changed"); },
	}, builder), /changed during the rebuild/);
	assert.equal(await rootfs(live), "changed");
});

test("shared rebuild updates only its arch/ref and doesn't remove objects with unknown users", async (t) => {
	const dir = await temp(t);
	const defaultRef = "test-base:latest";
	const env = { GONDOLIN_IMAGE_STORE: path.join(dir, "store"), GONDOLIN_DEFAULT_IMAGE: defaultRef };
	for (const [key, value] of Object.entries(env)) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	const images = await Promise.all([
		fixture(path.join(dir, "old"), "old"), fixture(path.join(dir, "arm"), "arm", "aarch64"),
		fixture(path.join(dir, "concurrent"), "concurrent"),
	]);
	const [old, arm, concurrent] = images.map((image) => importImageFromDirectory(image.outputDir));
	setImageRef(defaultRef, old.buildId, old.arch);
	setImageRef(defaultRef, arm.buildId, arm.arch);
	setImageRef("other:latest", old.buildId, old.arch);
	await assert.rejects(getRebuildTarget(old.assetDir, old.assetDir), /standalone/);
	const target = await getRebuildTarget(old.assetDir);
	assert.equal(target.kind, "shared");
	let closed = false;
	await assert.rejects(rebuildImage(target, {
		...options(dir), activate: async (final) => { setImageRef(defaultRef, concurrent.buildId, concurrent.arch); return final; },
		close: async () => { closed = true; },
	}, builder), /changed during the rebuild/);
	assert(closed);
	assert.equal(resolveImageSelector(defaultRef, old.arch).buildId, concurrent.buildId);
	setImageRef(defaultRef, old.buildId, old.arch);
	await assert.rejects(rebuildImage(target, { ...options(dir), activate: async () => { throw Error("boot failed"); } }, builder), /boot failed/);
	assert.equal(resolveImageSelector(defaultRef, old.arch).buildId, old.buildId);
	const replacement = await rebuildImage(target, options(dir), builder);
	assert.equal(resolveImageSelector(defaultRef, old.arch).assetDir, replacement);
	assert.equal(resolveImageSelector(defaultRef, arm.arch).buildId, arm.buildId);
	assert.equal(listImageRefs().find(({ reference }) => reference === "other:latest")?.targets.x86_64, old.buildId);
	assert.equal(await rootfs(old.assetDir), "old");
});
