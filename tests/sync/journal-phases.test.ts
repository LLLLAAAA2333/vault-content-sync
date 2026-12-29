import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	appendFile,
	readdir,
	readFile,
	rename,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { Journal } from "@/sync/state";
import { setup, sync } from "./helpers";

async function batch(size = 12) {
	const { a, A } = await setup();
	const journal = A.journal;
	const state = await journal.load();
	for (let i = 0; i < size; i++) {
		const path = `目录/笔记 ${i}.md`;
		state.pending[path] = {
			id: randomUUID(),
			path,
			local: null,
			remote: null,
			desired: null,
			localDesired: null,
			phase: "prepared",
		};
	}
	await journal.save(state);
	const first = Object.values(state.pending)[0];
	assert(first);
	return {
		journal,
		state,
		first,
		log: join(journal.dir, "000000000001.phases"),
		restart: () => new Journal(resolve(a), journal.identity),
	};
}

it("uses a compact phase log for a batch, with independent concurrent readers and a final snapshot", async () => {
	const { journal, state, log, restart } = await batch(24);
	await journal.locked(async () => {
		for (const intent of Object.values(state.pending)) {
			intent.phase = "remote";
			await journal.savePhase(state, intent);
			expect((await journal.load()).pending[intent.path]?.phase).toBe("remote");
			intent.phase = "local";
			await Promise.all([journal.savePhase(state, intent), journal.load()]);
		}
	});
	expect(await restart().load()).toEqual(state);
	const checkpoints = async () =>
		(await readdir(journal.dir)).filter((file) => file.endsWith(".json"));
	expect(await checkpoints()).toHaveLength(1);
	expect((await readFile(log)).length).toBeLessThan(
		JSON.stringify(state).length * 2,
	);
	state.pending = {};
	await journal.save(state);
	expect(await checkpoints()).toHaveLength(2);
	expect((await restart().load()).pending).toEqual({});
});

it("recovers only the complete prefix of a torn log and resumes in a fresh checkpoint", async () => {
	const { journal, state, first, log, restart } = await batch();
	first.phase = "remote";
	await journal.savePhase(state, first);
	first.phase = "local";
	await journal.savePhase(state, first);
	await truncate(log, (await readFile(log)).length - 7);
	const partial = await readFile(log);
	const next = restart();
	const restored = await next.load();
	const pending = restored.pending[first.path];
	assert(pending?.phase === "remote");
	pending.phase = "local";
	await next.savePhase(restored, pending);
	expect((await restart().load()).pending[first.path]?.phase).toBe("local");
	expect(await readFile(log)).toEqual(partial);
});

it("refuses unknown IDs, phase skips, and corrupt complete entries", async () => {
	const { journal, state, first, log, restart } = await batch();
	first.phase = "local";
	await expect(journal.savePhase(state, first)).rejects.toThrow("transition");
	first.phase = "remote";
	await expect(
		journal.savePhase(state, { ...first, id: randomUUID() }),
	).rejects.toThrow("Unbound");
	await journal.savePhase(state, first);
	const line = await readFile(log, "utf8");
	await writeFile(log, line.replace("remote", "local"));
	await expect(restart().load()).rejects.toThrow("Corrupt");
	await writeFile(log, line.replace(first.id, randomUUID()));
	await expect(restart().load()).rejects.toThrow("Unknown");
	await writeFile(log, line);
	await appendFile(log, line);
	await expect(restart().load()).rejects.toThrow("Corrupt");
});

it.runIf(process.platform !== "win32")(
	"does not read or append through a redirected phase log",
	async () => {
		const { journal, state, first, log, restart } = await batch();
		const outside = resolve(`${log}.moved`);
		await rename(log, outside);
		await symlink(outside, log);
		first.phase = "remote";
		await expect(journal.savePhase(state, first)).rejects.toThrow();
		await expect(restart().load()).rejects.toThrow();
		expect(await readFile(outside, "utf8")).toBe("");
	},
);

it("retains existing checkpoint behavior for a small batch", async () => {
	const { journal, state, first, restart } = await batch(8);
	first.phase = "remote";
	await journal.savePhase(state, first);
	expect(
		(await readdir(journal.dir)).filter((file) => file.endsWith(".phases")),
	).toEqual([]);
	expect((await restart().load()).pending[first.path]?.phase).toBe("remote");
});

it("loads an older format-2 snapshot without consuming an orphaned sidecar", async () => {
	const { journal, state, first, log, restart } = await batch();
	await writeFile(
		join(journal.dir, "000000000001.json"),
		JSON.stringify(state),
	);
	await rename(log, join(journal.dir, "000000000002.phases"));
	const next = restart();
	const legacy = await next.load();
	const intent = legacy.pending[first.path];
	assert(intent);
	intent.phase = "remote";
	await next.savePhase(legacy, intent);
	expect(await readdir(journal.dir)).toContain("000000000003.json");
	expect((await restart().load()).pending[first.path]?.phase).toBe("remote");
});

it("resumes an engine batch after the first remote write without uploading it again", async () => {
	const { a, A, server } = await setup();
	for (let i = 0; i < 10; i++) await writeFile(join(a, `${i}.md`), `note ${i}`);
	const persist = A.journal.savePhase.bind(A.journal);
	A.journal.savePhase = async (state, intent) => {
		await persist(state, intent);
		throw new Error("interrupted");
	};
	await expect(sync(A)).rejects.toThrow("interrupted");
	expect((await A.journal.load()).pending["0.md"]?.phase).toBe("remote");
	A.journal.savePhase = persist;
	await A.recover();
	expect((await A.journal.load()).pending).toEqual({});
	expect(server.counters.put).toBe(10);
});
