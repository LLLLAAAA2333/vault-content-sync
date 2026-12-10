import { createHash } from "node:crypto";
import type { VerificationStorage } from "./verification-cache";

/** One replaceable record per vault in this Obsidian profile, outside the vault. */
export class DeviceVerificationStore implements VerificationStorage {
	private readonly key: string;
	constructor(vault: string) {
		this.key = createHash("sha256").update(vault).digest("hex");
	}
	read() {
		return this.transaction("readonly");
	}
	async write(value?: unknown) {
		await this.transaction("readwrite", value);
	}
	private async transaction(mode: IDBTransactionMode, value?: unknown) {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const open = indexedDB.open("vault-content-sync-verification", 1);
			open.onupgradeneeded = () => open.result.createObjectStore("vaults");
			open.onerror = () =>
				reject(
					new Error("Cannot open the verification cache", {
						cause: open.error,
					}),
				);
			open.onsuccess = () => resolve(open.result);
			open.onblocked = () => {
				open.onsuccess = () => open.result.close();
				reject(new Error("Verification cache is busy"));
			};
		});
		try {
			return await new Promise<unknown>((resolve, reject) => {
				const tx = db.transaction("vaults", mode);
				const store = tx.objectStore("vaults");
				const request =
					mode === "readonly"
						? store.get(this.key)
						: value === undefined
							? store.delete(this.key)
							: store.put(value, this.key);
				tx.oncomplete = () => resolve(request.result);
				tx.onabort = () =>
					reject(
						new Error("Verification cache transaction aborted", {
							cause: tx.error,
						}),
					);
			});
		} finally {
			db.close();
		}
	}
}
