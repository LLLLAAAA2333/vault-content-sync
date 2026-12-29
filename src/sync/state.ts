import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import { checkpoint } from "./checkpoint";
import { absent, syncDir } from "./files";
import { type Intent, META, type State } from "./model";
import { dictionary, hasErrorCode, isRecord } from "./validation";

const BATCH_THRESHOLD = 8;
const ID_LENGTH = 36;
const MAX_RECORD_BYTES = ID_LENGTH + " remote ".length + 64 + 1;
const READ_ONLY =
	constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const nextPhase = {
	prepared: "remote",
	remote: "local",
	local: undefined,
} as const;

// This cursor belongs to a particular loaded state. Concurrent previews must
// never move the writer to another snapshot or change its append position.
class PhaseLog {
	private readonly positions = new Map<
		string,
		{ path: string; phase: Intent["phase"] }
	>();
	private offset = 0;
	partial = false;

	constructor(
		private readonly name: string,
		state: State,
	) {
		for (const intent of Object.values(state.pending)) {
			if (this.positions.has(intent.id)) throw new Error("Duplicate intent ID");
			this.positions.set(intent.id, { path: intent.path, phase: intent.phase });
		}
	}

	// Only the next transition is valid. All fields on disk are ASCII and the
	// checksum binds the record to its checkpoint, position, and exact intent.
	private record(intent: Intent, phase: Intent["phase"]) {
		const data = [
			basename(this.name),
			this.offset,
			intent.path,
			intent.id,
			phase,
		];
		const checksum = createHash("sha256")
			.update(JSON.stringify(data))
			.digest("hex");
		return `${intent.id} ${phase} ${checksum}\n`;
	}

	async replay(state: State) {
		const handle = await fs.open(this.name, READ_ONLY);
		try {
			const stat = await handle.stat();
			if (
				!stat.isFile() ||
				stat.nlink !== 1 ||
				stat.size > this.positions.size * 2 * MAX_RECORD_BYTES
			)
				throw new Error("Invalid phase journal");
			const lines = (await handle.readFile("latin1")).split("\n");
			const tail = lines.pop();
			if (tail && tail.length >= MAX_RECORD_BYTES)
				throw new Error("Corrupt phase journal");
			this.partial = !!tail;
			for (const line of lines) {
				const position = this.positions.get(line.slice(0, ID_LENGTH));
				const intent = position && state.pending[position.path];
				const phase = intent && nextPhase[intent.phase];
				if (!position || !intent || intent.blocked || !phase)
					throw new Error("Unknown or completed phase intent");
				if (this.record(intent, phase) !== `${line}\n`)
					throw new Error("Corrupt phase journal");
				intent.phase = phase;
				position.phase = phase;
				this.offset += line.length + 1;
			}
		} finally {
			await handle.close();
		}
	}

	async append(intent: Intent) {
		const position = this.positions.get(intent.id);
		if (!position || position.path !== intent.path || intent.blocked)
			throw new Error("Unknown phase intent");
		const phase = intent.phase;
		if (phase === position.phase) return;
		if (nextPhase[position.phase] !== phase)
			throw new Error("Invalid phase transition");
		const entry = this.record(intent, phase);
		const handle = await fs.open(
			this.name,
			constants.O_WRONLY |
				constants.O_APPEND |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK,
		);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.nlink !== 1 || stat.size !== this.offset)
				throw new Error("Phase journal changed");
			await handle.writeFile(entry);
			await handle.sync();
			position.phase = phase;
			this.offset += entry.length;
		} finally {
			await handle.close();
		}
	}
}

export class Journal {
	readonly dir: string;
	readonly blobs: string;
	private readonly batches = new WeakMap<State, PhaseLog>();
	constructor(
		root: string,
		readonly identity: string,
	) {
		this.dir = join(root, META);
		this.blobs = join(this.dir, "versions");
	}
	async load(): Promise<State> {
		const st = await absent(this.dir);
		if (!st)
			return {
				format: 2,
				identity: this.identity,
				baseline: dictionary<string | null>(),
				pending: dictionary<Intent>(),
			};
		if (!st.isDirectory() || st.isSymbolicLink())
			throw new Error("Invalid state directory");
		const latest = (await fs.readdir(this.dir))
			.filter((n) => /^\d{12}\.json$/.test(n))
			.sort()
			.at(-1);
		if (!latest)
			return {
				format: 2,
				identity: this.identity,
				baseline: dictionary<string | null>(),
				pending: dictionary<Intent>(),
			};
		const handle = await fs.open(join(this.dir, latest), READ_ONLY);
		let value: unknown;
		try {
			if (!(await handle.stat()).isFile())
				throw new Error("Invalid checkpoint");
			value = JSON.parse(await handle.readFile("utf8"));
		} finally {
			await handle.close();
		}
		const state = checkpoint(value, this.identity);
		if (isRecord(value) && value.phaseLog !== undefined) {
			if (value.phaseLog !== 1) throw new Error("Unsupported phase journal");
			const log = new PhaseLog(
				join(this.dir, `${latest.slice(0, 12)}.phases`),
				state,
			);
			await log.replay(state);
			this.batches.set(state, log);
		}
		return state;
	}
	private async ensure() {
		for (const dir of [this.dir, this.blobs, join(this.dir, "displaced")]) {
			const before = await absent(dir);
			if (before && (!before.isDirectory() || before.isSymbolicLink()))
				throw new Error("Unsafe journal directory");
			if (!before)
				await fs.mkdir(dir).catch((e: unknown) => {
					if (!hasErrorCode(e, "EEXIST")) throw e;
				});
			const after = await fs.lstat(dir);
			if (!after.isDirectory() || after.isSymbolicLink())
				throw new Error("Unsafe journal directory");
		}
	}

	blob(hash: string) {
		if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid content hash");
		return join(this.blobs, hash);
	}
	async save(state: State) {
		await this.ensure();
		// A crash before publishing the JSON may leave an empty sidecar. Never
		// reuse that number or attach another checkpoint's phase records.
		const latest = (await fs.readdir(this.dir))
			.filter((n) => /^\d{12}\.(json|phases)$/.test(n))
			.sort()
			.at(-1);
		const next = String(latest ? Number(latest.slice(0, 12)) + 1 : 1).padStart(
			12,
			"0",
		);
		if (next.length !== 12) throw new Error("Checkpoint number exhausted");
		let log: PhaseLog | undefined;
		if (Object.keys(state.pending).length > BATCH_THRESHOLD) {
			const path = join(this.dir, `${next}.phases`);
			log = new PhaseLog(path, state);
			const file = await fs.open(path, "wx", 0o600);
			try {
				await file.sync();
			} finally {
				await file.close();
			}
			await syncDir(this.dir);
		}
		const temp = join(this.dir, `.checkpoint-${randomUUID()}`);
		const h = await fs.open(temp, "wx", 0o600);
		try {
			await h.writeFile(
				JSON.stringify(log ? { ...state, phaseLog: 1 } : state),
			);
			await h.sync();
		} finally {
			await h.close();
		}
		await fs.rename(temp, join(this.dir, `${next}.json`));
		await syncDir(this.dir);
		if (log) this.batches.set(state, log);
		else this.batches.delete(state);
	}
	async savePhase(state: State, intent: Intent): Promise<void> {
		if (
			state.identity !== this.identity ||
			state.pending[intent.path] !== intent
		)
			throw new Error("Unbound phase intent");
		const log = this.batches.get(state);
		// Never append to a torn record. Keep the old log intact and publish a
		// new snapshot containing the complete prefix and this transition.
		if (!log || log.partial) return this.save(state);
		if (!(await fs.lstat(this.dir)).isDirectory())
			throw new Error("Unsafe journal directory");
		await log.append(intent);
	}
	async locked<T>(fn: () => Promise<T>): Promise<T> {
		await this.ensure();
		const own = `${process.pid}-${randomUUID()}.lock`;
		const lock = join(this.dir, own);
		const h = await fs.open(lock, "wx", 0o600);
		await h.close();
		try {
			for (const name of await fs.readdir(this.dir)) {
				if (name === own || !/^\d+-[a-f0-9-]+\.lock$/.test(name)) continue;
				const pid = Number(name.split("-")[0]);
				try {
					process.kill(pid, 0);
					throw new Error("Another operation holds the journal");
				} catch (e) {
					if (!hasErrorCode(e, "ESRCH")) throw e;
				}
			}
			return await fn();
		} finally {
			await fs.unlink(lock);
		}
	}
}
