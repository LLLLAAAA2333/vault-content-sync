import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { AuthenticationError } from "./auth";
import { collectionUrl, isLoopback } from "./connection";
import { DavLock } from "./dav-lock";
import { digest, smallText } from "./files";
import { request, responseText } from "./http";
import {
	MANIFEST_PATH,
	type ManifestStorage,
	strongETag,
	WebDavManifest,
} from "./manifest-storage";
import { grantedWriteMode, type WriteAccess, writeScope } from "./write-access";

export { request, responseText } from "./http";

import {
	excluded,
	type Listing,
	META,
	type Seen,
	type Store,
	safePath,
} from "./model";

export interface DavOptions {
	url: string;
	username?: string;
	password?: string;
	isolatedMock?: boolean;
	writeAccess?: WriteAccess;
	commitAllowed?: () => boolean;
	useManifest?: boolean;
	excludedRoots?: readonly string[];
}

const manifestAccess = Symbol("WebDAV manifest access");

function davChildren(parent: Element, name: string) {
	return Array.from(parent.children).filter(
		(child) => child.namespaceURI === "DAV:" && child.localName === name,
	);
}

function listingProperties(entry: Element, seafileObjectIds: boolean) {
	const ok = /^HTTP\/\d(?:\.\d)? 200(?: |$)/;
	let type: Element | undefined;
	const tags: string[] = [];
	if (davChildren(entry, "status").some((s) => !ok.test(s.textContent ?? "")))
		throw new Error("Unreadable DAV resource");
	for (const group of davChildren(entry, "propstat")) {
		const statuses = davChildren(group, "status");
		const props = davChildren(group, "prop");
		const prop = props[0];
		if (statuses.length !== 1 || props.length !== 1 || !prop)
			throw new Error("Invalid DAV property status");
		const status = statuses[0]?.textContent ?? "";
		if (!ok.test(status)) {
			// The optional getetag property commonly has its own 404 propstat.
			if (
				/^HTTP\/\d(?:\.\d)? (?:403|404)(?: |$)/.test(status) &&
				prop.children.length === 1 &&
				davChildren(prop, "getetag").length === 1
			) {
				tags.push("");
				continue;
			}
			throw new Error("Partial DAV property failure");
		}
		for (const resourceType of davChildren(prop, "resourcetype")) {
			if (type) throw new Error("Duplicate DAV resource type");
			type = resourceType;
		}
		for (const tag of davChildren(prop, "getetag"))
			tags.push(tag.children.length ? "" : (tag.textContent?.trim() ?? ""));
	}
	if (!type) throw new Error("Missing DAV resource type");
	let tag = tags.length === 1 ? tags[0] : undefined;
	// SeafDAV lists the object ID without the quotes its file GET supplies.
	// This value is only compared with a cached GET, never used for If-Match.
	if (seafileObjectIds && tag && /^[0-9a-f]{40}$/i.test(tag)) tag = `"${tag}"`;
	return {
		folder: davChildren(type, "collection").length > 0,
		version: tag && strongETag(tag) ? tag : undefined,
	};
}

export class WebDavStore implements Store {
	readonly manifest?: ManifestStorage;
	readonly root: URL;
	readonly excludedRoots: readonly string[];
	readonly identity: string;
	readonly headers: Record<string, string>;
	private disabled = false;
	private mock = false;
	private access?: WriteAccess;
	private scope: string;
	private lock?: DavLock;
	private committing = false;
	private readonly commitAllowed?: () => boolean;
	get writeMode() {
		if (this.disabled) return undefined;
		return this.mock || this.commitAllowed?.()
			? "full"
			: grantedWriteMode(this.access, this.scope);
	}
	get writable() {
		return this.writeMode !== undefined;
	}
	set writable(value: boolean) {
		if (value)
			throw new Error("Verify write access before enabling synchronization");
		this.disabled = true;
	}
	checkWriteLease() {
		if (!this.writable) throw new Error("WebDAV 连接已改变，请重新打开变更。");
		if (this.mock || this.committing) return;
		if (!this.lock) throw new Error("同步写入必须持有独占目录锁。");
		this.lock.conditions();
	}
	async exclusive<T>(task: () => Promise<T>): Promise<T> {
		if (!this.writable)
			throw new Error("Write capability unknown; verify this connection first");
		if (this.mock) return task();
		if (this.lock || this.committing) throw new Error("已有同步操作正在运行。");
		if (this.commitAllowed || this.writeMode === "create-only") {
			this.committing = true;
			try {
				return await task();
			} finally {
				this.committing = false;
			}
		}
		const lock = new DavLock(this.root, this.headers);
		this.lock = lock;
		try {
			return await lock.run(task);
		} finally {
			this.lock = undefined;
		}
	}
	/** Compare decoded segments, never decoded separators or string prefixes. */
	private relativePath(target: URL): string {
		if (
			target.origin !== this.root.origin ||
			target.search ||
			target.hash ||
			target.username ||
			target.password
		)
			throw new Error("DAV path outside root");
		const segments = (url: URL) => {
			const path = url.pathname.slice(1).replace(/\/$/, "");
			return path
				? path.split("/").map((part) => {
						const value = decodeURIComponent(part);
						if (value.includes("/")) throw new Error("Encoded path separator");
						return safePath(value);
					})
				: [];
		};
		const root = segments(this.root),
			path = segments(target);
		if (path.length < root.length || root.some((part, i) => part !== path[i]))
			throw new Error("DAV path outside root");
		return path.slice(root.length).join("/");
	}
	/** Read collection metadata only: no recursion, file GET, or writes. */
	async testConnection(): Promise<void> {
		let res: IncomingMessage;
		try {
			res = await request(
				this.root,
				"PROPFIND",
				{
					...this.headers,
					Depth: "0",
					"Content-Type": "application/xml",
					"Cache-Control": "no-cache",
				},
				'<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
				15_000,
			);
		} catch {
			throw new Error("连接失败或超时，请检查网络、地址和服务器证书。");
		}
		const status = res.statusCode ?? 0;
		if (status === 401) {
			res.destroy();
			throw new AuthenticationError();
		}
		if (status !== 207) {
			res.destroy();
			const messages: Record<number, string> = {
				401: "身份验证失败，请检查用户名和密码。",
				403: "没有访问权限，请检查账号的目录权限。",
				404: "目录不存在，请检查 WebDAV 文件夹地址。",
				405: "该地址不支持 WebDAV，请填写 WebDAV 入口。",
			};
			throw new Error(
				messages[status] ??
					(status >= 300 && status < 400
						? "服务器要求跳转，请直接填写最终 WebDAV 文件夹地址。"
						: `服务器未返回有效的 WebDAV 响应（HTTP ${status}）。`),
			);
		}
		try {
			const xml = new DOMParser().parseFromString(
				await responseText(res, 64 * 1024),
				"application/xml",
			);
			const entries = Array.from(
				xml.getElementsByTagNameNS("DAV:", "response"),
			);
			const entry = entries[0];
			if (
				xml.getElementsByTagName("parsererror").length ||
				xml.documentElement.localName !== "multistatus" ||
				xml.documentElement.namespaceURI !== "DAV:" ||
				entries.length !== 1 ||
				!entry
			)
				throw new Error("Invalid collection response");
			const href = entry.getElementsByTagNameNS("DAV:", "href")[0]?.textContent;
			const target = href ? new URL(href, this.root) : null;
			const statuses = Array.from(
				entry.getElementsByTagNameNS("DAV:", "status"),
			);
			if (
				!target ||
				this.relativePath(target) !== "" ||
				!statuses.length ||
				statuses.some(
					(node) =>
						!/^HTTP\/\d(?:\.\d)? 200(?: |$)/.test(node.textContent ?? ""),
				) ||
				!entry.getElementsByTagNameNS("DAV:", "collection").length
			)
				throw new Error("Not the requested readable collection");
		} catch {
			res.destroy();
			throw new Error("未能确认目录可读，请检查地址是否指向 WebDAV 文件夹。");
		}
	}
	constructor(options: DavOptions) {
		this.root = collectionUrl(options.url);
		if (options.username && !options.password)
			throw new AuthenticationError("尚未填写密码，请在插件设置中输入密码。");
		this.excludedRoots = (options.excludedRoots ?? []).map(safePath);
		const loopback = isLoopback(this.root);
		this.identity = `dav:${this.root.href}:${createHash("sha256")
			.update(options.username ?? "")
			.digest("hex")}`;
		this.headers = options.username
			? {
					Authorization: `Basic ${Buffer.from(`${options.username}:${options.password ?? ""}`).toString("base64")}`,
				}
			: {};
		this.mock = options.isolatedMock === true && loopback;
		this.access = options.writeAccess;
		this.commitAllowed = options.commitAllowed;
		this.scope = writeScope(options);
		if (options.useManifest !== false && !options.writeAccess) {
			this.manifest = new WebDavManifest(
				(path, method, headers, body) =>
					this.call(path, method, headers, body, manifestAccess),
				() => {
					this.checkWriteLease();
					if (this.writeMode !== "full")
						throw new Error("当前连接不允许更新云端索引。");
				},
			);
		}
	}
	url(path: string) {
		safePath(path);
		if (excluded(path, this.excludedRoots)) throw new Error("Excluded target");
		return new URL(
			path.split("/").map(encodeURIComponent).join("/"),
			this.root,
		);
	}
	async call(
		path: string,
		method: string,
		headers: Record<string, string> = {},
		body?: Readable | string,
		access?: typeof manifestAccess,
	) {
		// Ordinary file operations must never be able to address synchronization metadata.
		const metadata =
			access === manifestAccess && (path === META || path === MANIFEST_PATH);
		const target = metadata
			? new URL(path, this.root)
			: path
				? this.url(path)
				: this.root;
		if (method === "PROPFIND" && !target.pathname.endsWith("/"))
			target.pathname += "/";
		const response = await request(
			target,
			method,
			{ ...this.headers, ...headers, "Cache-Control": "no-cache" },
			body,
		);
		if (response.statusCode === 401) {
			response.destroy();
			throw new AuthenticationError();
		}
		return response;
	}
	async read(path: string, archive?: string): Promise<Seen> {
		const res = await this.call(path, "GET");
		if (res.statusCode === 404) {
			res.resume();
			return null;
		}
		if (res.statusCode !== 200) {
			res.resume();
			throw new Error(`WebDAV GET HTTP ${res.statusCode}`);
		}
		const value = await digest(res, archive, path);
		const etag = res.headers.etag ?? "";
		return { ...value, version: etag };
	}
	async scanRead(path: string, cached?: Seen, listedVersion?: string) {
		if (!cached || !strongETag(cached.version))
			return { seen: await this.read(path), reused: false };
		if (listedVersion === cached.version)
			return { seen: { ...cached }, reused: true };
		if (listedVersion) return { seen: await this.read(path), reused: false };
		// If-None-Match uses weak comparison. Reuse only when the response also
		// supplies the identical strong validator for the byte representation.
		const res = await this.call(path, "GET", {
			"If-None-Match": cached.version,
		});
		if (res.statusCode === 304) {
			res.resume();
			if (res.headers.etag === cached.version)
				return { seen: { ...cached }, reused: true };
			return { seen: await this.read(path), reused: false };
		}
		if (res.statusCode !== 200) {
			res.resume();
			throw new Error(`WebDAV GET HTTP ${res.statusCode}`);
		}
		const value = await digest(res, undefined, path);
		return {
			seen: { ...value, version: res.headers.etag ?? "" },
			reused: false,
		};
	}

	async text(path: string, expected: Seen) {
		if (!expected || expected.size > 1024 * 1024) return null;
		const res = await this.call(path, "GET");
		if (res.statusCode !== 200) {
			res.resume();
			throw new Error("Text read failed");
		}
		return smallText(res, expected);
	}

	async list(): Promise<Listing> {
		const versions = new Map<string, string>();
		const result: Listing = { files: [], excluded: [], folders: [], versions };
		const seafileObjectIds =
			this.root.origin === "https://pan.ustc.edu.cn" &&
			this.root.pathname.startsWith("/seafdav/");
		const queue = [""];
		const seen = new Set<string>();
		while (queue.length) {
			const dir = queue.shift()!;
			if (seen.has(dir)) throw new Error("Repeated collection");
			seen.add(dir);
			const res = await this.call(
				dir,
				"PROPFIND",
				{ Depth: "1", "Content-Type": "application/xml" },
				'<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/></d:prop></d:propfind>',
			);
			if (res.statusCode !== 207) {
				res.resume();
				throw new Error(`WebDAV listing HTTP ${res.statusCode}`);
			}
			const xml = new DOMParser().parseFromString(
				await responseText(res),
				"application/xml",
			);
			if (
				xml.getElementsByTagName("parsererror").length ||
				xml.documentElement.localName !== "multistatus" ||
				xml.documentElement.namespaceURI !== "DAV:"
			)
				throw new Error("Invalid DAV listing");
			const responses = davChildren(xml.documentElement, "response");
			let self = false;
			const unique = new Set<string>();
			for (const entry of responses) {
				const hrefs = davChildren(entry, "href");
				const href = hrefs[0]?.textContent;
				if (hrefs.length !== 1 || !href) throw new Error("Invalid DAV href");
				const u = new URL(href, this.root);
				const path = this.relativePath(u);
				const { folder, version } = listingProperties(entry, seafileObjectIds);
				if (path === dir) {
					if (!folder || self) throw new Error("Invalid collection self");
					self = true;
					continue;
				}
				safePath(path);
				if (
					path.slice(
						0,
						path.lastIndexOf("/") < 0 ? 0 : path.lastIndexOf("/"),
					) !== dir ||
					unique.has(path)
				)
					throw new Error("Invalid Depth 1 response");
				unique.add(path);
				if (excluded(path, this.excludedRoots)) {
					result.excluded.push(path);
					continue;
				}
				if (folder) {
					result.folders.push(path);
					queue.push(path);
				} else {
					result.files.push(path);
					if (version) versions.set(path, version);
				}
			}
			if (!self) throw new Error("Incomplete listing: collection missing");
		}
		return result;
	}
	async change(
		path: string,
		expected: Seen,
		source: string | null,
		_id: string,
	) {
		if (!this.writable)
			throw new Error(
				"Remote writes disabled: atomic server guarantees not established",
			);
		if (
			this.writeMode === "create-only" &&
			(expected !== null || source === null)
		)
			throw new Error("当前连接仅允许新建缺失文件。");
		const conditions = () => {
			this.checkWriteLease();
			return this.lock?.conditions() ?? {};
		};
		conditions();
		if (excluded(path, this.excludedRoots)) throw new Error("Excluded target");
		// Apache may briefly expose a weak validator immediately after a write.
		// Recheck the bytes before accepting a fresh strong validator.
		for (
			let attempt = 0;
			(this.lock || this.commitAllowed) &&
			expected &&
			!/^"[^"\r\n]+"$/.test(expected.version) &&
			attempt < 12;
			attempt++
		) {
			await delay(250);
			conditions();
			const fresh = await this.read(path);
			if (!fresh || fresh.hash !== expected.hash)
				throw new Error("Content changed while waiting for a strong ETag");
			expected = fresh;
		}
		if (expected && !/^"[^"\r\n]+"$/.test(expected.version))
			throw new Error("Strong ETag required");
		if (!source && !expected) return;
		if (source && !expected) {
			const parts = path.split("/");
			for (let i = 1; i < parts.length; i++) {
				const res = await this.call(
					parts.slice(0, i).join("/"),
					"MKCOL",
					conditions(),
				);
				const status = res.statusCode;
				res.resume();
				if (![201, 405].includes(status ?? 0))
					throw new Error(`WebDAV MKCOL HTTP ${status}`);
			}
		}
		const headers: Record<string, string> = expected
			? { "If-Match": expected.version }
			: { "If-None-Match": "*" };
		if (source)
			headers["Content-Length"] = String((await fs.stat(source)).size);
		const res = await this.call(
			path,
			source ? "PUT" : "DELETE",
			{ ...headers, ...conditions() },
			source
				? createReadStream(source, { highWaterMark: 64 * 1024 })
				: undefined,
		);
		const status = res.statusCode ?? 0;
		if (status === 401) {
			res.destroy();
			throw new AuthenticationError();
		}
		await responseText(res);
		if (![200, 201, 204].includes(status))
			throw new Error(
				status === 412
					? "Remote precondition failed"
					: `WebDAV mutation HTTP ${status}`,
			);
		// RFC 9110 §9.3.4: a successful PUT validator describes the
		// submitted bytes. Only a fresh, unambiguous strong tag is usable.
		const tags = res.headersDistinct.etag;
		const tag = tags?.length === 1 ? tags[0] : undefined;
		return source && tag && strongETag(tag) && tag !== expected?.version
			? tag
			: undefined;
	}
}
