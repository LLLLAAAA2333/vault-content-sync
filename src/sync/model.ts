import { AuthenticationError } from "./auth";
import type { ManifestStorage } from "./manifest-storage";
import { dictionary } from "./validation";
import type { WriteMode } from "./write-access";
export const META = ".plain-sync";
export const PROBE_PREFIX = ".vault-content-sync-check-";
export const EXCLUDED = [
	// Defense in depth: also exclude old/default config folders on every device.
	// The active (possibly custom) Vault.configDir is separately passed as excludedRoots.
	".obsidian",
	".claudian",
	".git",
	".sync_state.json",
	".sync_trash",
	".DS_Store",
	META,
	".trash",
];
export type Seen = {
	hash: string;
	syncHash?: string;
	size: number;
	version: string;
} | null;
export type Kind =
	| "equal"
	| "upload"
	| "download"
	| "delete-local"
	| "delete-remote"
	| "conflict"
	| "unknown"
	| "excluded";
export interface Row {
	path: string;
	kind: Kind;
	local: Seen;
	remote: Seen;
	reason?: string;
}
export function isCreation(row: Row): boolean {
	return (
		(row.kind === "upload" && !!row.local && row.remote === null) ||
		(row.kind === "download" && row.local === null && !!row.remote)
	);
}
export interface Listing {
	files: string[];
	excluded: string[];
	folders: string[];
	versions?: ReadonlyMap<string, string>;
}
export interface Store {
	readonly manifest?: ManifestStorage;
	readonly writeMode?: WriteMode;
	exclusive?<T>(task: () => Promise<T>): Promise<T>;
	checkWriteLease?(): void;
	readonly excludedRoots?: readonly string[];
	identity: string;
	list(): Promise<Listing>;
	read(path: string, archive?: string): Promise<Seen>;
	scanRead?(
		path: string,
		cached?: Seen,
		listedVersion?: string,
	): Promise<{ seen: Seen; reused: boolean }>;
	text(path: string, expected: Seen): Promise<string | null>;
	/** An unchanged PUT representation may return its strong HTTP validator. */
	change(
		path: string,
		expected: Seen,
		source: string | null,
		id: string,
	): Promise<string | undefined>;
	parked?(id: string): Promise<Seen>;
	writable: boolean;
}
export interface Scan {
	// Indexed entries have no HTTP validators and need no second device-local copy.
	indexed?: boolean;
	// A verified directory scan can seed or repair the index only on explicit commit.
	rebuild?: { basis: string | null; identity: string };
	omitted?: string[];
	reused?: number;
	files: Record<string, Seen>;
	excluded: string[];
	folders: string[];
	errors: Record<string, string>;
	bytes: number;
}
export interface Intent {
	id: string;
	reservation?: string;
	path: string;
	local: Seen;
	remote: Seen;
	desired: string | null;
	localDesired: string | null;
	phase: "prepared" | "remote" | "local";
	blocked?: boolean;
}
export interface State {
	format: 2;
	identity: string;
	baseline: Record<string, string | null>;
	pending: Record<string, Intent>;
}
export interface Preview {
	baselineUpdates?: number;
	verificationMode?: "incremental" | "full";
	rows: Row[];
	local: Scan;
	remote: Scan;
	readBytes: number;
	writes: number;
}
export function hashOf(seen: Seen): string | null {
	return seen?.syncHash ?? seen?.hash ?? null;
}
export function safePath(path: string): string {
	if (
		!path ||
		path.startsWith("/") ||
		path.includes("\\") ||
		[...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
		path.split("/").some((p) => !p || p === "." || p === "..")
	)
		throw new Error("Unsafe relative path");
	return path;
}
export function excluded(path: string, roots: readonly string[] = []): boolean {
	const key = path.normalize("NFC").toLowerCase();
	if (
		roots.some((root) => {
			const name = root.normalize("NFC").toLowerCase();
			return key === name || key.startsWith(`${name}/`);
		})
	)
		return true;
	return path
		.split("/")
		.some(
			(p) =>
				p.toLowerCase().startsWith(PROBE_PREFIX) ||
				EXCLUDED.some((x) => x.toLowerCase() === p.toLowerCase()),
		);
}
export function classify(
	base: string | null | undefined,
	l: Seen,
	r: Seen,
): Kind {
	const a = hashOf(l),
		b = hashOf(r);
	if (a === b) return "equal";
	if (base === undefined)
		return a === null ? "download" : b === null ? "upload" : "conflict";
	if (a === base) return b === null ? "delete-local" : "download";
	if (b === base) return a === null ? "delete-remote" : "upload";
	return "conflict";
}
export interface ScanProgress {
	phase: "listing" | "reading";
	completed: number;
	total: number;
	bytes: number;
}
export async function scan(
	store: Store,
	onProgress?: (progress: ScanProgress) => void,
	previous?: Readonly<Record<string, Seen>>,
): Promise<Scan> {
	const result: Scan = {
		reused: 0,
		files: dictionary<Seen>(),
		excluded: [...(store.excludedRoots ?? [])],
		folders: [],
		errors: dictionary<string>(),
		bytes: 0,
	};
	try {
		onProgress?.({ phase: "listing", completed: 0, total: 0, bytes: 0 });
		const listing = await store.list();
		if (store.manifest)
			result.omitted = listing.excluded.filter((path) => !excluded(path));
		result.excluded = [...new Set([...result.excluded, ...listing.excluded])];
		result.folders = listing.folders;
		let cursor = 0;
		let completed = 0;
		let authenticationFailure: AuthenticationError | undefined;
		onProgress?.({
			phase: "reading",
			completed,
			total: listing.files.length,
			bytes: result.bytes,
		});
		await Promise.all(
			[0, 1].map(async () => {
				while (!authenticationFailure && cursor < listing.files.length) {
					const path = listing.files[cursor++];
					if (!path) continue;
					try {
						const { seen, reused } = store.scanRead
							? await store.scanRead(
									path,
									previous?.[path],
									listing.versions?.get(path),
								)
							: { seen: await store.read(path), reused: false };
						if (!seen) throw new Error("Listed file disappeared");
						result.files[path] = seen;
						if (reused) result.reused = (result.reused ?? 0) + 1;
						else result.bytes += seen.size;
					} catch (error) {
						if (error instanceof AuthenticationError)
							authenticationFailure = error;
						result.errors[path] = "File could not be fully verified";
					} finally {
						completed++;
						onProgress?.({
							phase: "reading",
							completed,
							total: listing.files.length,
							bytes: result.bytes,
						});
					}
				}
			}),
		);
		if (authenticationFailure) throw authenticationFailure;
	} catch (error) {
		if (error instanceof AuthenticationError) throw error;
		result.errors["/"] = "Directory listing incomplete or unavailable";
	}
	return result;
}
export function collisionCheck(
	filePaths: Set<string>,
	folders: Set<string>,
	paths: Set<string> = filePaths,
	excludedRoots: readonly string[] = [],
) {
	const spellings = new Map<string, Set<string>>();
	for (const path of [...paths, ...folders]) {
		if (excluded(path, excludedRoots)) continue;
		const parts = path.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const prefix = parts.slice(0, i).join("/");
			const k = prefix.normalize("NFC").toLowerCase();
			const set = spellings.get(k) ?? new Set();
			set.add(prefix);
			spellings.set(k, set);
		}
	}
	return (path: string) => {
		const parts = path.split("/");
		return (
			parts.some(
				(_, i) => i > 0 && filePaths.has(parts.slice(0, i).join("/")),
			) ||
			parts.some(
				(_, i) =>
					(spellings.get(
						parts
							.slice(0, i + 1)
							.join("/")
							.normalize("NFC")
							.toLowerCase(),
					)?.size ?? 0) > 1,
			) ||
			folders.has(path)
		);
	};
}

export function plan(state: State, local: Scan, remote: Scan): Preview {
	const excludedRoots = [...new Set([...local.excluded, ...remote.excluded])];
	const filePaths = new Set([
		...Object.keys(local.files),
		...Object.keys(remote.files),
	]);
	const paths = new Set([
		...Object.keys(state.baseline),
		...Object.keys(state.pending),
		...filePaths,
		...Object.keys(local.errors),
		...Object.keys(remote.errors),
	]);
	const collision = collisionCheck(
		filePaths,
		new Set([...local.folders, ...remote.folders]),
		paths,
		excludedRoots,
	);
	const incomplete =
		Object.keys(local.errors).length + Object.keys(remote.errors).length > 0;
	const rows: Row[] = [...paths].sort().map((path) => {
		const l = local.files[path] ?? null,
			r = remote.files[path] ?? null;
		if (excluded(path, excludedRoots))
			return { path, local: l, remote: r, kind: "excluded" };
		const clash = collision(path);
		return {
			path,
			local: l,
			remote: r,
			kind: incomplete
				? "unknown"
				: clash || state.pending[path]
					? "conflict"
					: classify(state.baseline[path], l, r),
			reason: incomplete
				? "Incomplete scan; no actions allowed"
				: clash
					? "Case, normalization or file/folder collision"
					: state.pending[path]
						? "Unfinished operation requires recovery"
						: l && r && hashOf(l) === hashOf(r) && l.hash !== r.hash
							? "Shared content matches; local updated excluded"
							: undefined,
		};
	});
	for (const path of excludedRoots)
		if (!paths.has(path))
			rows.push({ path, kind: "excluded", local: null, remote: null });
	return {
		rows,
		local,
		remote,
		baselineUpdates: rows.filter(
			(row) =>
				row.kind === "equal" && state.baseline[row.path] !== hashOf(row.local),
		).length,
		readBytes: local.bytes + remote.bytes,
		writes: rows.filter((r) =>
			["upload", "download", "delete-local", "delete-remote"].includes(r.kind),
		).length,
	};
}
