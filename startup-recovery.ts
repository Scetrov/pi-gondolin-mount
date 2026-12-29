import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import type { AssetManifest } from "@earendil-works/gondolin";

export type Backend = "krun" | "qemu" | "firecracker";
export type AlternateBackend = Exclude<Backend, "krun">;
export type RecoveryAction = "rebuild" | AlternateBackend;
export const QUIT = "Quit";
export const recoveryLabels: Record<RecoveryAction, string> = {
	rebuild: "Rebuild Virtual Machine",
	qemu: "Switch to QEMU",
	firecracker: "Switch to Firecracker",
};

export function parseBackend(value?: string): Backend | undefined {
	const name = value?.trim().toLowerCase();
	return name === "krun" || name === "qemu" || name === "firecracker" ? name : undefined;
}

function runnable(executable: string): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(executable, ["--version"], { timeout: 2500, maxBuffer: 64 * 1024 }, (error) => resolve(!error));
	});
}

async function kvmAccessible(): Promise<boolean> {
	try {
		await fs.access("/dev/kvm", constants.R_OK | constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

export async function alternateBackends(
	manifest: Pick<AssetManifest, "config" | "features"> | undefined | null,
	failed: Backend | undefined,
	host = { platform: process.platform, arch: process.arch, firecracker: process.env.GONDOLIN_FIRECRACKER, runnable, kvmAccessible },
): Promise<AlternateBackend[]> {
	const guestArch = manifest?.config?.arch;
	const hostArch = host.arch === "arm64" ? "aarch64" : host.arch === "x64" ? "x86_64" : undefined;
	const arch = guestArch ?? hostArch;
	const [qemu, firecracker] = await Promise.all([
		failed !== "qemu" && (arch === "aarch64" || arch === "x86_64") && host.runnable(`qemu-system-${arch}`),
		failed !== "firecracker" && host.platform === "linux" && !!hostArch && guestArch === hostArch &&
			manifest?.features?.includes("vsock") && (async () => {
				const binary = host.firecracker?.trim() || "firecracker";
				// execFile searches PATH, whereas Firecracker also accepts an explicit relative path.
				return await host.kvmAccessible() && host.runnable(binary);
			})(),
	]);
	return [...(qemu ? ["qemu" as const] : []), ...(firecracker ? ["firecracker" as const] : [])];
}

export async function recoverStartup<T>(options: {
	actions: Partial<Record<RecoveryAction, () => Promise<T | undefined>>>;
	select: (choices: string[]) => Promise<string | undefined>;
	report: (error: unknown) => void;
}): Promise<T | undefined> {
	const actionKeys = ["rebuild", "qemu", "firecracker"] as const;
	const remaining = actionKeys.filter((action) => options.actions[action]);
	while (true) {
		const choice = await options.select([...remaining.map((action) => recoveryLabels[action]), QUIT]);
		const action = remaining.find((key) => recoveryLabels[key] === choice);
		if (!action) return;
		try {
			const result = await options.actions[action]?.();
			if (result !== undefined) return result;
			// Declining confirmation or cancelling build context selection does not consume the action.
		} catch (error) {
			remaining.splice(remaining.indexOf(action), 1);
			options.report(error);
		}
	}
}
