import { isSeen } from "./checkpoint";
import { type Scan, type Seen, safePath } from "./model";
import { dictionary, isRecord } from "./validation";

export type VerificationMode = "incremental" | "full";
type Snapshot = { local: Record<string, Seen>; remote: Record<string, Seen> };
export interface VerificationStorage {
	read(): Promise<unknown>;
	write(value?: unknown): Promise<void>;
}

/** Verification hints only. Writes and recovery always check the actual files. */
export class VerificationCache {
	private generation = 0;
	private scope = "";
	private snapshot?: Snapshot;
	private pendingWrite = Promise.resolve();
	constructor(
		private readonly storage?: VerificationStorage,
		private readonly maxEntries = 20_000,
		private readonly maxBytes = 16 * 1024 * 1024,
	) {}
	cancel() {
		this.generation++;
		this.snapshot = undefined;
	}
	clear() {
		this.cancel();
		if (this.scope) void this.persist();
	}
	async begin(scope: string, mode: VerificationMode) {
		const generation = ++this.generation;
		if (mode === "full" || scope !== this.scope) {
			this.scope = scope;
			this.snapshot = undefined;
			if (mode === "incremental" && this.storage) {
				try {
					await this.pendingWrite;
					const stored = await this.storage.read();
					if (
						generation === this.generation &&
						isRecord(stored) &&
						stored.format === 1 &&
						stored.scope === scope
					)
						this.snapshot = this.copy(stored.local, stored.remote);
				} catch {
					// Missing, inaccessible or invalid device data is a cold start.
				}
			}
		}
		return {
			generation,
			previous: generation === this.generation ? this.snapshot : undefined,
		};
	}
	async finish(generation: number, local?: Scan, remote?: Scan) {
		if (generation !== this.generation) return;
		this.snapshot =
			local &&
			remote &&
			!Object.keys(local.errors).length &&
			!Object.keys(remote.errors).length
				? this.copy(local.files, remote.indexed ? {} : remote.files)
				: undefined;
		await this.persist(this.snapshot);
	}
	private persist(snapshot?: Snapshot) {
		const storage = this.storage;
		if (storage) {
			const value = snapshot && { format: 1, scope: this.scope, ...snapshot };
			this.pendingWrite = this.pendingWrite
				.then(() => storage.write(value))
				.catch(() => {
					// Storage quota and disk failures must not prevent synchronization.
				});
		}
		return this.pendingWrite;
	}
	private copy(local: unknown, remote: unknown): Snapshot | undefined {
		if (!isRecord(local) || !isRecord(remote)) return;
		let entries = 0,
			bytes = 0;
		const snapshot: Snapshot = {
			local: dictionary<Seen>(),
			remote: dictionary<Seen>(),
		};
		for (const side of ["local", "remote"] as const) {
			for (const [path, seen] of Object.entries(
				side === "local" ? local : remote,
			)) {
				if (!isSeen(seen) || !seen) return;
				safePath(path);
				// Bound retained strings and record count, not engine-wide JS RSS.
				bytes += 2 * (path.length + seen.version.length + 256);
				if (++entries > this.maxEntries || bytes > this.maxBytes) return;
				const { hash, syncHash, size, version } = seen;
				snapshot[side][path] = {
					hash,
					size,
					version,
					...(syncHash && { syncHash }),
				};
			}
		}
		return snapshot;
	}
}
