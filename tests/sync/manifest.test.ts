import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PlainEngine } from "@/sync/engine";
import { LocalStore } from "@/sync/files";
import { MANIFEST_PATH } from "@/sync/manifest-storage";
import { WebDavStore } from "@/sync/webdav";
import { setup, sync } from "./helpers";

async function devices() {
	const { a, b, server } = await setup();
	function device(root: string, excludedRoots: string[] = []) {
		const remote = new WebDavStore({
			url: server.url,
			commitAllowed: () => true,
			excludedRoots,
		});
		return new PlainEngine(new LocalStore(root, excludedRoots), remote, root);
	}
	const A = device(a),
		B = device(b);
	const index = () => server.files.get(MANIFEST_PATH)?.body.toString("utf8");
	return { a, b, A, B, server, device, index };
}

it("adopts an existing vault once, then a cold device reads only the manifest, even after offline edits", async () => {
	const { a, b, A, B, server, device, index } = await devices();
	const text = "---\nupdated: local\n---\nbody";
	await writeFile(join(a, "note.md"), text);
	await mkdir(join(a, "assets"));
	const attachment = Buffer.alloc(512 * 1024, 196);
	await writeFile(join(a, "assets/keep.bin"), attachment);
	server.dirs.add("assets");
	server.put("assets/keep.bin", attachment);
	server.put("note.md", text.replace("local", "remote"));
	const first = await A.preview();
	expect(first.baselineUpdates).toBe(2);
	expect(first.writes).toBe(0);
	expect(index()).toBeUndefined();
	expect(await readdir(a)).not.toContain(".plain-sync");
	const requests = vi.spyOn(A.remote, "read");
	await A.run(first);
	expect(requests).not.toHaveBeenCalled();
	expect(index()).not.toContain("updated:");
	expect((await A.journal.load()).baseline["note.md"]).toBe(
		first.local.files["note.md"]?.syncHash,
	);
	const calls = vi.spyOn(B.remote as WebDavStore, "call");
	const cold = await B.preview();
	expect(calls.mock.calls.map(([path, method]) => [path, method])).toEqual([
		[MANIFEST_PATH, "GET"],
	]);
	expect(cold.remote.bytes).toBe(0);
	expect(cold.writes).toBe(2);
	await B.run(cold);
	expect(await readFile(join(b, "note.md"), "utf8")).toBe("body");
	await writeFile(join(a, "note.md"), text.replace("body", "later"));
	await sync(A);
	await writeFile(join(a, "another.md"), "second edit");
	await sync(A);
	await rm(join(a, "note.md"));
	await sync(A);
	const restarted = device(b);
	const after = vi.spyOn(restarted.remote as WebDavStore, "call");
	server.hooks.failList = true;
	const latest = await restarted.preview();
	expect(after.mock.calls.map(([path]) => path)).toEqual([MANIFEST_PATH]);
	expect(
		latest.rows
			.filter((r) => r.kind !== "excluded")
			.map((r) => [r.path, r.kind]),
	).toEqual([
		["another.md", "download"],
		["assets/keep.bin", "equal"],
		["note.md", "delete-local"],
	]);
	await restarted.run(latest);
	expect(after.mock.calls.some(([p]) => p === "assets/keep.bin")).toBe(false);
	expect(await readdir(b)).not.toContain("note.md");
	expect(await readFile(join(b, "another.md"), "utf8")).toBe("second edit");
});

it("publishes a selected upload, a merged conflict, and a deletion using the uploaded shared hashes", async () => {
	const { a, b, A, B, server } = await devices();
	await writeFile(join(a, "n.md"), "---\nupdated: a\n---\none\ntwo\nthree\n");
	await writeFile(join(a, "later.md"), "later");
	const first = await A.preview();
	await A.run({
		...first,
		rows: first.rows.filter((row) => row.path === "n.md"),
		writes: 1,
	});
	expect(server.files.has("later.md")).toBe(false);
	expect((await B.preview()).writes).toBe(1);
	await sync(B);
	await writeFile(join(a, "n.md"), "---\nupdated: a\n---\nONE\ntwo\nthree\n");
	await writeFile(join(b, "n.md"), "one\ntwo\nTHREE\n");
	await sync(A);
	const preview = await B.preview();
	const row = preview.rows.find((row) => row.path === "n.md");
	assert(row?.kind === "conflict");
	await B.resolve(row, "merge", preview.remote);
	expect((await A.preview()).rows.find((r) => r.path === "n.md")?.kind).toBe(
		"download",
	);
	await sync(A);
	expect(await readFile(join(a, "n.md"), "utf8")).toBe(
		"---\nupdated: a\n---\nONE\ntwo\nTHREE\n",
	);
	await rm(join(b, "n.md"));
	await sync(B);
	expect((await A.preview()).rows.find((r) => r.path === "n.md")?.kind).toBe(
		"delete-local",
	);
});

it("rebases overlapping writers on separate paths without publishing a stale whole snapshot", async () => {
	const { a, b, A, B, server, device } = await devices();
	await writeFile(join(a, "a.md"), "A");
	await writeFile(join(b, "b.md"), "B");
	const previewA = await A.preview(),
		previewB = await B.preview();
	let resume!: () => void, entered!: () => void;
	const gate = new Promise<void>((r) => {
		resume = r;
	});
	const started = new Promise<void>((r) => {
		entered = r;
	});
	let held = false;
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === MANIFEST_PATH && !held) {
			held = true;
			entered();
			await gate;
		}
	};
	const first = A.run(previewA);
	await started;
	try {
		await B.run(previewB);
	} finally {
		resume();
	}
	await first;
	server.hooks.failList = true;
	const fresh = await device(a).preview();
	expect(Object.keys(fresh.remote.files).sort()).toEqual(["a.md", "b.md"]);
	expect(fresh.rows.find((r) => r.path === "b.md")?.kind).toBe("download");
});

it("a pending mutation is visible after a lost response; recovery publishes without replaying the file", async () => {
	const { a, A, B, server, device } = await devices();
	await writeFile(join(a, "large.bin"), "unchanged");
	await sync(A);
	await writeFile(join(a, "n.md"), "edited");
	let writes = 0;
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === "n.md") {
			writes++;
			server.hooks.loseResponse = true;
		}
	};
	await expect(sync(A)).rejects.toThrow();
	server.hooks.failList = true;
	const read = vi.spyOn(B.remote as WebDavStore, "call");
	const interrupted = await B.preview();
	expect(read.mock.calls.map(([p]) => p)).toEqual([MANIFEST_PATH, "n.md"]);
	expect(interrupted.rows.find((r) => r.path === "n.md")?.kind).toBe(
		"download",
	);
	const restarted = device(a);
	await restarted.recover();
	expect((await restarted.journal.load()).pending).toEqual({});
	expect(writes).toBe(1);
	read.mockClear();
	expect((await B.preview()).writes).toBe(2);
	expect(read.mock.calls.map(([p]) => p)).toEqual([MANIFEST_PATH]);
});

it.each(["lost", "rejected"])(
	"recovers a %s final index publication after a batch",
	async (mode) => {
		const { a, A, B, server, device } = await devices();
		for (const path of ["a.md", "b.md"]) await writeFile(join(a, path), path);
		let metadata = 0;
		server.hooks.beforeCommit = async ({ path }) => {
			if (path !== MANIFEST_PATH || ++metadata !== 2) return;
			if (mode === "lost") server.hooks.loseResponse = true;
			else throw new Error("fault");
		};
		await expect(sync(A)).rejects.toThrow();
		const restarted = device(a);
		expect(
			Object.keys((await restarted.journal.load()).pending).sort(),
		).toEqual(["a.md", "b.md"]);
		const changes = vi.spyOn(restarted.remote, "change");
		await restarted.recover();
		expect(changes).not.toHaveBeenCalled();
		expect((await restarted.journal.load()).pending).toEqual({});
		const calls = vi.spyOn(B.remote as WebDavStore, "call");
		expect((await B.preview()).writes).toBe(2);
		expect(calls.mock.calls.map(([p]) => p)).toEqual([MANIFEST_PATH]);
	},
);

it("rejects a corrupt or unreadable index, permits explicit full repair and bootstraps a missing index without inferring deletion", async () => {
	const { a, A, B, server, index } = await devices();
	await writeFile(join(a, "n.md"), "keep");
	await sync(A);
	server.hooks.forbidden = MANIFEST_PATH;
	await expect(A.preview()).rejects.toThrow("403");
	server.hooks.forbidden = null;
	server.put(MANIFEST_PATH, index().replace("n.md", "bogus.md"));
	await expect(A.preview()).rejects.toThrow("索引损坏");
	const corrupt = index();
	const reviewed = await A.preview(undefined, "full");
	expect(reviewed.writes).toBe(0);
	expect(index()).toEqual(corrupt);
	await A.run(reviewed);
	expect((await B.preview()).remote.files["n.md"]).toBeDefined();
	server.files.delete(MANIFEST_PATH);
	server.hooks.failList = true;
	const failed = await A.preview();
	expect(failed.rows.some((row) => row.kind === "delete-local")).toBe(false);
	await expect(A.run(failed)).rejects.toThrow("Incomplete");
	server.hooks.failList = false;
	const recovered = await A.preview();
	expect(recovered.writes).toBe(0);
	await A.run(recovered);
	expect(index()).toBeDefined();
});

it("preserves data outside a device's exclusion scope and discovers previously unscanned roots", async () => {
	const { a, b, server, device } = await devices();
	server.dirs.add("private");
	server.put("private/old.md", "remote");
	const narrow = device(a, ["private"]);
	await writeFile(join(a, "public.md"), "public");
	await sync(narrow);
	const wide = device(b);
	const first = await wide.preview();
	expect(first.rows.find((r) => r.path === "private/old.md")?.kind).toBe(
		"download",
	);
	await wide.run(first);
	server.hooks.failList = true;
	await writeFile(join(a, "public.md"), "new public");
	await sync(narrow);
	const next = await wide.preview();
	expect(next.remote.files["private/old.md"]).toBeDefined();
	expect(next.rows.find((r) => r.path === "public.md")?.kind).toBe("download");
});

it("recovers the original reservation even if resolving it failed before metadata publication", async () => {
	const { a, A, server, device } = await devices();
	await writeFile(join(a, "n.md"), "first");
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === "n.md") throw new Error("interrupted");
	};
	await expect(sync(A)).rejects.toThrow();
	await writeFile(join(a, "n.md"), "second");
	const first = (await A.preview()).rows.find((row) => row.path === "n.md");
	assert(first?.kind === "conflict");
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === MANIFEST_PATH) throw new Error("interrupted");
	};
	await expect(A.resolve(first, "local")).rejects.toThrow();
	server.hooks.beforeCommit = null;
	const restarted = device(a);
	const second = (await restarted.preview()).rows.find(
		(row) => row.path === "n.md",
	);
	assert(second?.kind === "conflict");
	await restarted.resolve(second, "local");
	expect(server.files.get("n.md").body.toString()).toBe("second");
	expect((await restarted.journal.load()).pending).toEqual({});
});

it("allows another device to acknowledge a transferred file and commit its own addition", async () => {
	const { a, b, A, B, server } = await devices();
	await writeFile(join(a, "x.md"), "same");
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === "x.md") server.hooks.loseResponse = true;
	};
	await expect(sync(A)).rejects.toThrow();
	server.hooks.beforeCommit = null;
	await writeFile(join(b, "x.md"), "same");
	await writeFile(join(b, "y.md"), "new");
	await sync(B);
	expect(server.files.get("y.md").body.toString()).toBe("new");
	await A.recover();
	expect((await A.journal.load()).pending).toEqual({});
	expect(
		(await A.preview()).rows.find((row) => row.path === "y.md")?.kind,
	).toBe("download");
});

it("checks new file and directory collisions when a stale client commits to a newer index", async () => {
	const { a, b, A, B, server } = await devices();
	await mkdir(join(a, "Notes"));
	await mkdir(join(b, "notes"));
	await writeFile(join(a, "Notes/a.md"), "A");
	await writeFile(join(b, "notes/b.md"), "B");
	const before = await B.preview();
	await sync(A);
	await expect(B.run(before)).rejects.toThrow("路径发生冲突");
	expect(server.files.has("notes/b.md")).toBe(false);
});

it("keeps known files across full scans with differing exclusions", async () => {
	const { a, b, server, device } = await devices();
	for (const root of ["X", "Y"]) {
		server.dirs.add(root);
		server.put(`${root}/file.md`, root);
	}
	const A = device(a, ["X"]),
		B = device(b, ["Y"]);
	await sync(A);
	await sync(B);
	server.hooks.failList = true;
	for (const [engine, visible] of [
		[A, "Y"],
		[B, "X"],
	] as const) {
		const preview = await engine.preview();
		expect(Object.keys(preview.remote.files)).toEqual([`${visible}/file.md`]);
		expect(preview.writes).toBe(0);
	}
});

it("indexes a batch once, confirms selected recovery only and preserves the remaining paths after restart", async () => {
	const { a, A, B, server, device } = await devices();
	for (let i = 0; i < 12; i++)
		await writeFile(join(a, `n${i}.md`), `value ${i}`);
	const requests: string[] = [];
	server.hooks.beforeCommit = async ({ path }) => {
		requests.push(path);
		if (path === "n11.md") server.hooks.loseResponse = true;
	};
	await expect(sync(A)).rejects.toThrow();
	expect(requests.filter((p) => p === MANIFEST_PATH)).toHaveLength(2);
	const restarted = device(a);
	const before = await restarted.journal.load();
	const lost = before.pending["n11.md"];
	assert(lost);
	server.hooks.beforeCommit = null;
	await restarted.recover(new Map([[lost.path, lost.id]]));
	expect(server.files.has("n2.md")).toBe(false);
	const remaining = await restarted.journal.load();
	expect(remaining.pending["n11.md"]).toBeUndefined();
	expect(remaining.pending["n2.md"]).toBeDefined();
	await device(a).recover();
	const calls = vi.spyOn(B.remote as WebDavStore, "call");
	expect((await B.preview()).writes).toBe(12);
	expect(calls.mock.calls.map(([p]) => p)).toEqual([MANIFEST_PATH]);
});

it("never trusts a staged download or deletion after its remote precondition changes", async () => {
	const { a, b, A, B, server } = await devices();
	await writeFile(join(a, "n.md"), "base");
	await sync(A);
	const download = await B.preview();
	server.put("n.md", "unexpected");
	await expect(B.run(download)).rejects.toThrow("changed");
	expect(await readdir(b)).not.toContain("n.md");
	await rm(join(a, "n.md"));
	const deletion = await A.preview();
	await expect(A.run(deletion)).rejects.toThrow("changed");
	expect(server.files.get("n.md").body.toString()).toBe("unexpected");
	const accurate = await A.preview(undefined, "full");
	expect(accurate.rows.find((row) => row.path === "n.md")?.kind).toBe(
		"conflict",
	);
	await A.run(accurate);
	expect(
		(await A.preview()).rows.find((row) => row.path === "n.md")?.kind,
	).toBe("conflict");
});

it("rejects a competing write to the same path between reservation and PUT", async () => {
	const { a, b, A, B, server } = await devices();
	await writeFile(join(a, "n.md"), "A");
	await writeFile(join(b, "n.md"), "B");
	const stale = await B.preview();
	let resume!: () => void, entered!: () => void;
	const gate = new Promise<void>((r) => {
		resume = r;
	});
	const started = new Promise<void>((r) => {
		entered = r;
	});
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === "n.md") {
			entered();
			await gate;
		}
	};
	const writing = sync(A);
	await started;
	try {
		await expect(B.run(stale)).rejects.toThrow("另一台设备");
	} finally {
		resume();
	}
	await writing;
	await B.recover();
	expect((await B.journal.load()).pending["n.md"]?.blocked).toBe(true);
	expect(server.files.get("n.md").body.toString()).toBe("A");
	expect(await readFile(join(b, "n.md"), "utf8")).toBe("B");
});

it("uses the uploaded attachment hash with a fresh strong PUT tag and never downloads its bytes back", async () => {
	const { a, A, B, server } = await devices();
	const file = "picture.bin";
	await writeFile(join(a, file), Buffer.alloc(1024 * 1024, 21));
	const bodyRequests: string[] = [];
	const call = (A.remote as WebDavStore).call.bind(A.remote);
	vi.spyOn(A.remote as WebDavStore, "call").mockImplementation(
		async (...args) => {
			const response = await call(...args);
			if (args[1] === "GET" && args[0] === file && response.statusCode === 200)
				bodyRequests.push(file);
			return response;
		},
	);
	const first = await A.preview();
	await A.run(first);
	expect(server.counters.notModified).toBeGreaterThan(0);
	expect(bodyRequests).toEqual([]);
	const peer = await B.preview();
	expect(peer.remote.files[file]?.hash).toBe(first.local.files[file]?.hash);
	const before = server.counters.bodies;
	await B.run(peer);
	// One index validation plus the attachment itself. Later checks use HTTP 304.
	expect(server.counters.bodies - before).toBe(2);
});

it("cannot bypass an unavailable index validator by retrying a reserved upload", async () => {
	const { a, A, server } = await devices();
	await writeFile(join(a, "n.md"), "remains local");
	server.hooks.responseEtag = "";
	await expect(sync(A)).rejects.toThrow("版本标记");
	await expect(A.recover()).rejects.toThrow("强 ETag");
	expect(server.files.has("n.md")).toBe(false);
	server.hooks.responseEtag = null;
	await A.recover();
	expect(server.files.get("n.md").body.toString()).toBe("remains local");
});

it("does not rebuild over an unknown future format, even on manual verification", async () => {
	const { A, server, index } = await devices();
	const future = JSON.stringify({ format: 9, policy: "future" });
	server.put(MANIFEST_PATH, future);
	await expect(A.preview()).rejects.toThrow("格式");
	await expect(A.preview(undefined, "full")).rejects.toThrow("格式");
	expect(index()).toBe(future);
	expect(server.counters.put).toBe(0);
});
