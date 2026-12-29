import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { responseText } from "./http";
import { META } from "./model";
import { byteChunks } from "./validation";

export const MANIFEST_PATH = `${META}/manifest.json` as const;
const BYTE_LIMIT = 64 * 1024 * 1024;
const WEAK_PREFIX = "weak-body-sha256:";

export interface ManifestStorage {
	read(): Promise<{ text: string; etag: string } | null>;
	replace(text: string, expected: string | null): Promise<void>;
}

export class ManifestConflict extends Error {
	constructor() {
		super("云端索引已变化，请刷新变更后重试。");
	}
}

export function strongETag(value: string) {
	return /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
}

type ManifestRequest = (
	path: typeof META | typeof MANIFEST_PATH,
	method: "GET" | "MKCOL" | "PUT",
	headers?: Record<string, string>,
	body?: string,
) => Promise<IncomingMessage>;

function checkSize(bytes: number) {
	if (bytes > BYTE_LIMIT) throw new Error("云端索引超过 64 MiB，已停止同步。");
}

// A local comparison token only. A weak validator cannot identify exact bytes.
function weakToken(text: string) {
	return WEAK_PREFIX + createHash("sha256").update(text).digest("hex");
}

export class WebDavManifest implements ManifestStorage {
	constructor(
		private call: ManifestRequest,
		private checkWrite: () => void,
	) {}

	async read() {
		const response = await this.call(MANIFEST_PATH, "GET");
		const status = response.statusCode;
		if (status !== 200) {
			response.destroy();
			if (status === 404) return null;
			throw new Error(`读取云端索引失败（HTTP ${status}）。`);
		}
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const chunks: string[] = [];
		let size = 0;
		for await (const chunk of byteChunks(response)) {
			size += chunk.length;
			checkSize(size);
			chunks.push(decoder.decode(chunk, { stream: true }));
		}
		chunks.push(decoder.decode());
		const text = chunks.join("");
		const tags = response.headersDistinct.etag;
		let etag = tags?.length === 1 ? (tags[0] ?? "") : "";
		if (etag.startsWith("W/") && strongETag(etag.slice(2)))
			etag = weakToken(text);
		else if (!strongETag(etag)) etag = "";
		return { text, etag };
	}

	private async writeTag(expected: string) {
		if (strongETag(expected)) return expected;
		// Apache can return a temporary weak ETag just after PUT. Never promote
		// the tag ourselves or accept a later strong tag for different bytes.
		if (expected.startsWith(WEAK_PREFIX)) {
			for (let attempt = 0; attempt < 12; attempt++) {
				await delay(250);
				this.checkWrite();
				const fresh = await this.read();
				if (fresh?.etag === expected) continue;
				if (!fresh || weakToken(fresh.text) !== expected)
					throw new ManifestConflict();
				if (strongETag(fresh.etag)) return fresh.etag;
				break;
			}
		}
		throw new Error("更新云端索引需要服务器提供强 ETag。");
	}

	async replace(text: string, expected: string | null) {
		this.checkWrite();
		const length = Buffer.byteLength(text);
		checkSize(length);
		if (/[\uD800-\uDFFF]/u.test(text))
			throw new Error("云端索引含有无效的 Unicode 字符。");
		const headers: Record<string, string> = {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(length),
		};
		if (expected === null) {
			const collection = await this.call(META, "MKCOL");
			const status = collection.statusCode;
			await responseText(collection, 64 * 1024);
			if (status !== 201 && status !== 405)
				throw new Error(`创建云端索引目录失败（HTTP ${status}）。`);
			headers["If-None-Match"] = "*";
		} else {
			headers["If-Match"] = await this.writeTag(expected);
		}
		this.checkWrite();
		const response = await this.call(MANIFEST_PATH, "PUT", headers, text);
		const status = response.statusCode;
		if (status === 412) {
			response.destroy();
			throw new ManifestConflict();
		}
		await responseText(response, 64 * 1024);
		if (![200, 201, 204].includes(status ?? 0))
			throw new Error(`写入云端索引失败（HTTP ${status}）。`);
	}
}
