import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AssetManifest } from "@earendil-works/gondolin";
import { alternateBackends, parseBackend, QUIT, recoverStartup, recoveryLabels } from "../startup-recovery.ts";

const guest: Pick<AssetManifest, "config" | "features"> = {
	config: { arch: "x86_64", distro: "alpine" }, features: ["vsock"],
};

test("checks architecture, PATH or configured executable, vsock, and KVM", async () => {
	const commands: string[] = [];
	const host = {
		platform: "linux" as const, arch: "x64" as const, firecracker: "/opt/bin/firecracker",
		runnable: async (cmd: string) => { commands.push(cmd); return true; }, kvmAccessible: async () => true,
	};
	assert.deepEqual(await alternateBackends(guest, "krun", host), ["qemu", "firecracker"]);
	assert.deepEqual(commands, ["qemu-system-x86_64", "/opt/bin/firecracker"]);
	assert.deepEqual(await alternateBackends(guest, "qemu", host), ["firecracker"]);
	assert.deepEqual(await alternateBackends({ ...guest, features: [] }, undefined, host), ["qemu"]);
	assert.deepEqual(await alternateBackends(guest, undefined, { ...host, arch: "arm64" }), ["qemu"]);
	assert.deepEqual(await alternateBackends(guest, undefined, { ...host, platform: "darwin" }), ["qemu"]);
	assert.deepEqual(await alternateBackends(guest, undefined, { ...host, kvmAccessible: async () => false }), ["qemu"]);
	assert.deepEqual(await alternateBackends(guest, undefined, { ...host, runnable: async () => false }), []);
	assert.equal(parseBackend(" QEMU "), "qemu");
});

test("failed actions aren't retried automatically; cancellation and Quit are distinct", async () => {
	let rebuilds = 0;
	const next = [recoveryLabels.rebuild, recoveryLabels.rebuild, recoveryLabels.firecracker, QUIT];
	const menus: string[][] = [];
	const errors: unknown[] = [];
	const result = await recoverStartup({
		actions: {
			rebuild: async () => { if (++rebuilds > 1) throw Error("build failed"); },
			firecracker: async () => { throw Error("boot failed"); },
		},
		select: async (choices) => { menus.push(choices); return next.shift(); },
		report: (error) => { errors.push(error); },
	});
	assert.equal(result, undefined);
	assert.deepEqual(menus, [
		[recoveryLabels.rebuild, recoveryLabels.firecracker, QUIT], [recoveryLabels.rebuild, recoveryLabels.firecracker, QUIT],
		[recoveryLabels.firecracker, QUIT], [QUIT],
	]);
	assert.equal(errors.length, 2);
	const unexpected = (error: unknown) => assert.fail(String(error));
	assert.equal(await recoverStartup({ actions: {}, select: async () => undefined, report: unexpected }), undefined);
	assert.equal(await recoverStartup({ actions: { qemu: async () => "started" }, select: async () => recoveryLabels.qemu, report: unexpected }), "started");
});

test("extension quits on TUI dismissal and fails headless without invoking recovery UI", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gondolin-startup-test-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const moduleUrl = new URL("../index.ts", import.meta.url).href;
	const code = `
		import assert from 'node:assert/strict';
		const { default: extension } = await import(${JSON.stringify(moduleUrl)});
		const handlers = {};
		extension({ on(name, fn) { handlers[name] = fn; }, registerTool() {}, registerCommand() {} });
		const interactive = process.env.TEST_MODE === 'tui';
		let shutdown = false;
		await handlers.session_start({}, {
			mode: interactive ? 'tui' : 'print', hasUI: interactive,
			ui: { theme: { fg: (_, text) => text }, setStatus() {}, notify() {},
				async select(_, choices) { assert(interactive); assert(choices.includes('Quit')); },
			},
			shutdown() { shutdown = true; },
		});
		assert(shutdown);
		const result = await handlers.tool_call();
		assert.equal(result.block, true);
	`;
	const env = { ...process.env, GONDOLIN_GUEST_DIR: path.join(dir, "missing"), GONDOLIN_VMM: "qemu" };
	const args = ["--input-type=module", "--eval", code];
	execFileSync(process.execPath, args, { cwd: dir, env: { ...env, TEST_MODE: "tui" }, timeout: 10_000 });
	const headless = spawnSync(process.execPath, args, { cwd: dir, env: { ...env, TEST_MODE: "print" }, encoding: "utf8", timeout: 10_000 });
	assert.equal(headless.status, 1);
	assert.match(headless.stderr, /Gondolin startup failed:/);
	assert.doesNotMatch(headless.stderr, /AssertionError|rebuild_dir=/);
});
