import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { AuthenticationError } from "@/sync/auth";
import { MANIFEST_PATH, ManifestConflict } from "@/sync/manifest-storage";
import { WebDavStore } from "@/sync/webdav";
import { setup } from "./helpers";

async function fixture() {
	const { server } = await setup();
	const dav = new WebDavStore({ url: server.url, commitAllowed: () => true });
	const manifest = dav.manifest;
	assert(manifest);
	const replace = (text: string, expected: string | null) =>
		dav.exclusive(() => manifest.replace(text, expected));
	return { server, dav, manifest, replace };
}

it("isolates the manifest from user paths and protects both creation and replacement", async () => {
	const { server, dav, manifest, replace } = await fixture();
	expect(await manifest.read()).toBeNull();
	await expect(dav.read(MANIFEST_PATH)).rejects.toThrow("Excluded");
	await expect(dav.call(MANIFEST_PATH, "PUT")).rejects.toThrow("Excluded");
	await expect(manifest.replace("{}", null)).rejects.toThrow();
	await expect(replace("\uD800", null)).rejects.toThrow("Unicode");
	expect([...server.dirs]).toEqual([""]);
	const original = '{"name":"测试"}';
	await replace(original, null);
	const snapshot = await manifest.read();
	assert(snapshot);
	expect(snapshot.text).toBe(original);
	await expect(replace("{}", null)).rejects.toBeInstanceOf(ManifestConflict);
	await replace('{"id":1}', snapshot.etag);
	await expect(replace("{}", snapshot.etag)).rejects.toBeInstanceOf(
		ManifestConflict,
	);
	expect((await manifest.read())?.text).toBe('{"id":1}');
});

it("does not mistake authentication failures, denied access, or invalid UTF-8 for a missing manifest", async () => {
	const { server, manifest } = await fixture();
	server.hooks.unauthorized = MANIFEST_PATH;
	await expect(manifest.read()).rejects.toBeInstanceOf(AuthenticationError);
	server.hooks.unauthorized = null;
	server.hooks.forbidden = MANIFEST_PATH;
	await expect(manifest.read()).rejects.toThrow("403");
	server.hooks.forbidden = null;
	server.put(MANIFEST_PATH, Buffer.from([34, 0xff, 34]));
	await expect(manifest.read()).rejects.toThrow();
});

it("requires a fresh strong ETag for the exact bytes initially read under a weak tag", async () => {
	const { server, manifest, replace } = await fixture();
	await replace("first", null);
	server.hooks.responseEtag = 'W/"weak"';
	const weak = await manifest.read();
	assert(weak);
	server.hooks.responseEtag = null;
	await replace("second", weak.etag);
	server.hooks.responseEtag = 'W/"weak"';
	const stale = await manifest.read();
	assert(stale);
	server.put(MANIFEST_PATH, "third");
	await manifest.read(); // A concurrent observer gets the same weak tag for new bytes.
	server.hooks.responseEtag = null;
	await expect(replace("fourth", stale.etag)).rejects.toBeInstanceOf(
		ManifestConflict,
	);
	await expect(replace("fourth", "")).rejects.toThrow("强 ETag");
	expect((await manifest.read())?.text).toBe("third");
});
