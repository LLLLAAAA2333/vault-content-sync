import { createHash } from "node:crypto";
import { isSeen } from "./checkpoint";
import { CONTENT_POLICY, isMarkdown } from "./content";
import { ManifestConflict, type ManifestStorage } from "./manifest-storage";
import {
	collisionCheck,
	excluded,
	hashOf,
	type Intent,
	type Scan,
	type ScanProgress,
	type Seen,
	type Store,
	safePath,
	scan,
} from "./model";
import { dictionary, isRecord } from "./validation";
import type { VerificationMode } from "./verification-cache";

// Version tags belong to a particular HTTP response. A manifest hash is never
// authority for If-Match: the engine still reads the affected file at commit.
type FileEntry = Omit<NonNullable<Seen>, "version">;
type Reservation = Pick<Intent, "id" | "desired">;

interface Manifest {
	format: 1;
	policy: typeof CONTENT_POLICY;
	revision: number;
	files: Record<string, FileEntry>;
	folders: string[];
	omitted: string[];
	pending: Record<string, Reservation>;
}

function fingerprint(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

function encode(value: Manifest) {
	return JSON.stringify({
		...value,
		checksum: fingerprint(JSON.stringify(value)),
	});
}

function validPath(path: string) {
	safePath(path);
	return (
		!excluded(path) &&
		!/^[a-z]:\//i.test(path) &&
		!/[\uD800-\uDFFF]/u.test(path)
	);
}

function paths(value: unknown): string[] {
	if (
		!Array.isArray(value) ||
		!value.every(
			(p: unknown): p is string => typeof p === "string" && validPath(p),
		)
	)
		throw new Error("云端索引的目录无效。");
	return value;
}

function decode(text: string): Manifest {
	const parsed: unknown = JSON.parse(text);
	if (
		!isRecord(parsed) ||
		parsed.format === undefined ||
		parsed.policy === undefined
	)
		throw new Error("无效的云端索引。");
	if (parsed.format !== 1 || parsed.policy !== CONTENT_POLICY)
		throw new UnsupportedManifest("当前版本无法读取此云端索引格式。");
	const { checksum, ...data } = parsed;
	if (
		fingerprint(JSON.stringify(data)) !== checksum ||
		typeof data.revision !== "number" ||
		!Number.isSafeInteger(data.revision) ||
		data.revision < 1 ||
		!isRecord(data.files) ||
		!isRecord(data.pending)
	)
		throw new Error("云端索引校验失败。");
	const files = dictionary<FileEntry>();
	for (const [path, entry] of Object.entries(data.files)) {
		if (!validPath(path) || !isRecord(entry))
			throw new Error("无效的文件记录。");
		const seen = { ...entry, version: "" };
		if (
			!isSeen(seen) ||
			!seen ||
			(seen.syncHash !== undefined && !isMarkdown(path))
		)
			throw new Error("无效的文件摘要。");
		files[path] = fileEntry(seen);
	}
	const pending = dictionary<Reservation>();
	for (const [path, item] of Object.entries(data.pending)) {
		if (
			!validPath(path) ||
			!isRecord(item) ||
			typeof item.id !== "string" ||
			!/^[a-f0-9-]{36}$/.test(item.id) ||
			!(
				item.desired === null ||
				(typeof item.desired === "string" &&
					/^[a-f0-9]{64}$/.test(item.desired))
			)
		)
			throw new Error("无效的待提交记录。");
		pending[path] = { id: item.id, desired: item.desired };
	}
	return {
		format: 1,
		policy: CONTENT_POLICY,
		revision: data.revision,
		files,
		folders: paths(data.folders),
		omitted: paths(data.omitted),
		pending,
	};
}

class UnsupportedManifest extends Error {}

function fileEntry(seen: NonNullable<Seen>): FileEntry {
	const { hash, size, syncHash } = seen;
	return syncHash && hash !== syncHash
		? { hash, size, syncHash }
		: { hash, size };
}

function fromScan(result: Scan, prior?: Manifest): Manifest {
	const files = dictionary<FileEntry>();
	for (const [path, seen] of Object.entries(result.files)) {
		if (!seen || !validPath(path))
			throw new Error("无法为未核实的文件创建索引。");
		files[path] = fileEntry(seen);
	}
	// Exclusions are per device. Keep previously indexed subtrees outside
	// this scan's scope. Only never-inventoried roots need a future scan.
	const folders = new Set(paths(result.folders));
	const skipped = paths(result.omitted ?? []);
	const omitted = new Set(skipped);
	if (prior && skipped.length) {
		for (const [path, entry] of Object.entries(prior.files)) {
			if (excluded(path, skipped)) {
				files[path] = entry;
				omitted.delete(path);
			}
		}
		for (const path of prior.folders) {
			if (excluded(path, skipped)) {
				folders.add(path);
				omitted.delete(path);
			}
		}
		for (const path of prior.omitted) {
			if (excluded(path, skipped)) omitted.add(path);
		}
	}
	return {
		format: 1,
		policy: CONTENT_POLICY,
		revision: prior?.revision ?? 0,
		files,
		folders: [...folders],
		omitted: [...omitted],
		pending: prior?.pending ?? dictionary<Reservation>(),
	};
}

function sameContent(a: Manifest, b: Manifest) {
	return (
		Object.keys(a.files).length === Object.keys(b.files).length &&
		Object.entries(a.files).every(
			([path, file]) =>
				file.hash === b.files[path]?.hash &&
				file.syncHash === b.files[path]?.syncHash &&
				file.size === b.files[path]?.size,
		) &&
		JSON.stringify([...a.folders].sort()) ===
			JSON.stringify([...b.folders].sort()) &&
		JSON.stringify([...a.omitted].sort()) ===
			JSON.stringify([...b.omitted].sort())
	);
}

function addParents(folders: Set<string>, path: string) {
	let slash = path.indexOf("/");
	while (slash !== -1) {
		folders.add(path.slice(0, slash));
		slash = path.indexOf("/", slash + 1);
	}
}

async function indexedScan(store: Store, manifest: Manifest): Promise<Scan> {
	const roots = store.excludedRoots ?? [];
	const files = dictionary<Seen>();
	const folders = new Set(
		manifest.folders.filter((path) => !excluded(path, roots)),
	);
	const skipped = new Set([...roots, ...manifest.omitted]);
	for (const [path, entry] of Object.entries(manifest.files)) {
		if (excluded(path, roots)) continue;
		files[path] = { ...entry, version: "" };
	}
	let bytes = 0,
		reused = Object.keys(files).length;
	// A process may have exited between changing the ordinary file and
	// publishing its hash. Only reserved paths require a live check.
	for (const [path, pending] of Object.entries(manifest.pending)) {
		if (excluded(path, roots)) continue;
		const seen = await store.read(path);
		if (
			hashOf(seen) !== pending.desired &&
			(seen?.hash ?? null) !== (files[path]?.hash ?? null)
		)
			throw new Error("未完成的云端提交内容已变化，请执行完整核验。");
		if (files[path]) reused--;
		if (seen) {
			bytes += seen.size;
			files[path] = seen;
			addParents(folders, path);
		} else delete files[path];
	}
	return {
		indexed: true,
		files,
		folders: [...folders],
		excluded: [...skipped],
		errors: dictionary<string>(),
		bytes,
		reused,
	};
}

export async function previewRemote(
	store: Store,
	mode: VerificationMode,
	onProgress?: (progress: ScanProgress) => void,
	previous?: Readonly<Record<string, Seen>>,
): Promise<Scan> {
	if (!store.manifest) return scan(store, onProgress, previous);
	onProgress?.({ phase: "listing", completed: 0, total: 0, bytes: 0 });
	const stored = await store.manifest.read();
	let manifest: Manifest | undefined;
	if (stored) {
		try {
			manifest = decode(stored.text);
		} catch (error) {
			if (error instanceof UnsupportedManifest) throw error;
			if (mode !== "full")
				throw new Error(
					"云端索引损坏，请选择「完整核验所有文件」后确认重建。",
					{ cause: error },
				);
		}
	}
	if (
		manifest &&
		mode !== "full" &&
		!manifest.omitted.some((path) => !excluded(path, store.excludedRoots))
	) {
		const result = await indexedScan(store, manifest);
		const total = Object.keys(result.files).length;
		onProgress?.({
			phase: "reading",
			completed: total,
			total,
			bytes: result.bytes,
		});
		return result;
	}
	const result = await scan(store, onProgress, previous);
	if (
		!Object.keys(result.errors).length &&
		(!manifest || !sameContent(manifest, fromScan(result, manifest)))
	)
		result.rebuild = {
			basis: stored ? fingerprint(stored.text) : null,
			identity: store.identity,
		};
	return result;
}

export interface ConfirmedFile {
	intent: Intent;
	remote: Seen;
}

export class ManifestPathConflict extends Error {
	constructor(
		readonly path: string,
		message = "文件的云端版本已变化，请刷新后重新比较。",
	) {
		super(message);
	}
}

function checkPaths(manifest: Manifest, intents: readonly Intent[]) {
	const files = new Set([
		...Object.keys(manifest.files),
		...Object.keys(manifest.pending),
	]);
	const folders = new Set([...manifest.folders, ...manifest.omitted]);
	for (const { path } of intents) {
		if (!validPath(path)) throw new Error("无效的索引路径。");
		files.add(path);
	}
	for (const path of files) addParents(folders, path);
	const collides = collisionCheck(files, folders);
	for (const { path } of intents)
		if (collides(path))
			throw new ManifestPathConflict(path, "云端路径发生冲突，请刷新变更。");
}

function matches(manifest: Manifest, path: string, seen: Seen) {
	const entry = manifest.files[path];
	return (
		(entry?.hash ?? null) === (seen?.hash ?? null) &&
		(entry?.syncHash ?? entry?.hash ?? null) === hashOf(seen)
	);
}

// Retry only the conditional metadata update. The caller never replays a
// content PUT/DELETE in response to a racing writer on some other path.
async function editManifest(
	storage: ManifestStorage,
	edit: (
		stored: Awaited<ReturnType<ManifestStorage["read"]>>,
	) => Promise<Manifest | undefined>,
) {
	for (let attempt = 0; attempt < 5; attempt++) {
		const stored = await storage.read();
		const next = await edit(stored);
		if (!next) return;
		next.revision++;
		if (!Number.isSafeInteger(next.revision))
			throw new Error("云端索引版本超出范围。");
		const text = encode(next);
		try {
			await storage.replace(text, stored?.etag ?? null);
		} catch (error) {
			if (error instanceof ManifestConflict) continue;
			throw error;
		}
		const confirmed = await storage.read();
		if (!confirmed) throw new Error("无法确认云端索引已保存。");
		if (!confirmed.etag && Object.keys(next.pending).length)
			throw new Error("服务器没有提供云端索引的版本标记，已停止文件写入。");
		if (confirmed.text === text) return;
		// A concurrent client may already have appended its own reservation.
		// Re-check our changes against that revision before proceeding.
		if (!(await edit(confirmed))) return;
		throw new ManifestConflict();
	}
	throw new ManifestConflict();
}

async function baseManifest(
	store: Store,
	stored: Awaited<ReturnType<ManifestStorage["read"]>>,
	reviewed?: Scan,
) {
	const rebuild = reviewed?.rebuild;
	if (rebuild && reviewed) {
		if (rebuild.identity !== store.identity) throw new ManifestConflict();
		if (rebuild.basis === (stored ? fingerprint(stored.text) : null)) {
			let prior: Manifest | undefined;
			if (stored) {
				try {
					prior = decode(stored.text);
				} catch (error) {
					if (error instanceof UnsupportedManifest) throw error;
					// Only a successful manual full scan can approve this exact damaged revision.
				}
			}
			return { manifest: fromScan(reviewed, prior), changed: true };
		}
	}
	if (stored) {
		const manifest = decode(stored.text);
		if (manifest.omitted.some((path) => !excluded(path, store.excludedRoots)))
			throw new ManifestConflict();
		return { manifest, changed: false };
	}
	// Older previews, format-2 recovery records and a lost manifest all
	// require a real inventory. Never infer an empty collection from a 404.
	const result = await scan(store);
	if (Object.keys(result.errors).length)
		throw new Error("目录读取不完整，无法建立索引。");
	return { manifest: fromScan(result), changed: true };
}

export async function reserveManifest(
	store: Store,
	intents: readonly Intent[],
	agreements: readonly { path: string; remote: Seen }[],
	reviewed?: Scan,
) {
	const published = new Set<string>();
	if (!store.manifest) return published;
	await editManifest(store.manifest, async (stored) => {
		published.clear();
		if (
			stored &&
			!stored.etag &&
			intents.some((intent) => hashOf(intent.remote) !== intent.desired)
		)
			throw new Error("更新云端索引需要服务器提供强 ETag。");
		let { manifest, changed } = await baseManifest(store, stored, reviewed);
		checkPaths(manifest, intents);
		const folders = new Set(manifest.folders);
		for (const { path, remote } of agreements) {
			const pending = manifest.pending[path];
			if (pending && hashOf(remote) === pending.desired) {
				const actual = await store.read(path);
				if (hashOf(actual) !== pending.desired)
					throw new ManifestPathConflict(path);
				recordFile(manifest, path, actual);
				if (actual) addParents(folders, path);
				changed = true;
			}
			if (!matches(manifest, path, remote))
				throw new ManifestPathConflict(path);
		}
		for (const intent of intents) {
			const { path, desired, remote } = intent;
			const id = intent.reservation ?? intent.id;
			const pending = manifest.pending[path];
			if (
				pending?.id === id &&
				pending.desired === desired &&
				hashOf(remote) !== desired
			)
				continue;
			if (pending) {
				// An interrupted publisher may have already installed the target.
				// A reader can finish that metadata update after verifying its bytes.
				const actual = await store.read(path);
				if (hashOf(actual) !== pending.desired && pending.id !== id)
					throw new ManifestPathConflict(
						path,
						"另一台设备正在提交同一文件，请在原设备上完成或恢复提交。",
					);
				recordFile(manifest, path, actual);
				if (actual) addParents(folders, path);
				changed = true;
			}
			if (!matches(manifest, path, remote)) {
				// Lost response after a successful publication and before local acknowledgement.
				const current = manifest.files[path];
				if (
					(current?.syncHash ?? current?.hash ?? null) === desired &&
					hashOf(await store.read(path)) === desired
				) {
					// Never replay a mutation whose reservation was already finalized.
					published.add(path);
					continue;
				}
				throw new ManifestPathConflict(path);
			}
			if (hashOf(remote) === desired) continue;
			manifest.pending[path] = { id, desired };
			changed = true;
		}
		manifest.folders = [...folders];
		return changed ? manifest : undefined;
	});
	return published;
}

function recordFile(manifest: Manifest, path: string, file: Seen) {
	delete manifest.pending[path];
	if (file) manifest.files[path] = fileEntry(file);
	else delete manifest.files[path];
}

export async function publishManifest(
	store: Store,
	completed: readonly ConfirmedFile[],
) {
	if (
		!store.manifest ||
		!completed.some(({ intent }) => intent.desired !== hashOf(intent.remote))
	)
		return;
	await editManifest(store.manifest, async (stored) => {
		if (!stored) throw new ManifestConflict();
		const manifest = decode(stored.text);
		const folders = new Set(manifest.folders);
		let changed = false;
		for (const { intent, remote } of completed) {
			const { path } = intent;
			const id = intent.reservation ?? intent.id;
			if (intent.desired === hashOf(intent.remote)) continue;
			const pending = manifest.pending[path];
			if (pending?.id !== id) {
				if (!pending && matches(manifest, path, remote)) continue;
				throw new ManifestConflict();
			}
			if (hashOf(remote) !== pending.desired) throw new ManifestConflict();
			recordFile(manifest, path, remote);
			if (remote) addParents(folders, path);
			changed = true;
		}
		manifest.folders = [...folders];
		return changed ? manifest : undefined;
	});
}
