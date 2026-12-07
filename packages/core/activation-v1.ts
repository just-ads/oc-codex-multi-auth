import type { PluginInput } from "@opencode-ai/plugin";
import { resolve } from "node:path";
import { createPluginRuntime } from "./index-runtime.js";
import { createStorageScope } from "./lib/storage/state.js";

type Slot = { run: ReturnType<typeof createStorageScope>; runtime: ReturnType<typeof createPluginRuntime>; leases: number; closing?: Promise<void> };
// Separate package installs in the same V1 host can resolve distinct Core copies.
const key = Symbol.for("oc-codex-multi-auth.core.activation.v1.2");
const host = globalThis as typeof globalThis & { [key]?: WeakMap<PluginInput["client"], Map<string, Slot>> };
const registry = host[key] ??= new WeakMap();

export async function acquireV1Runtime({ client, directory, worktree }: PluginInput) {
	const path = resolve(directory ?? worktree ?? process.cwd());
	const slots = registry.get(client) ?? new Map<string, Slot>();
	registry.set(client, slots);
	let slot = slots.get(path);
	while (slot?.closing) {
		await slot.closing;
		slot = slots.get(path);
	}
	if (!slot) {
		const run = createStorageScope();
		slot = { run, runtime: run(() => createPluginRuntime({ client, directory: path, deferHostAuth: true })), leases: 0 };
		slots.set(path, slot);
	}
	const current = slot;
	current.leases++;
	try {
		const runtime = await current.runtime;
		let released: Promise<void> | undefined;
		const release = () => {
			if (released) return released;
			if (--current.leases === 0) {
				current.closing = current.run(() => runtime.dispose()).finally(() => { slots.delete(path); });
			}
			return released = current.closing ?? Promise.resolve();
		};
		return { runtime, run: current.run, release };
	} catch (error) {
		if (slots.get(path) === current) slots.delete(path);
		throw error;
	}
}
