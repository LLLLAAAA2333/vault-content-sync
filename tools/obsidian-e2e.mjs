import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	copyFile,
	mkdir,
	readdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import net from "node:net";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import core from "../dist/sync-core.cjs";
import { startMock } from "./mock-server.mjs";

const root = resolve("runtime", `obsidian-${Date.now()}`),
	vault = join(root, "vault"),
	profile = join(root, "profile");
const plugin = join(vault, ".obsidian/plugins/vault-content-sync");
await mkdir(plugin, { recursive: true });
await mkdir(profile, { recursive: true });
const artifactRoot = join("artifacts", `obsidian-${Date.now()}`);
await mkdir(artifactRoot, { recursive: true });
for (const file of ["main.js", "styles.css", "manifest.json"])
	await copyFile(join("dist/vault-content-sync", file), join(plugin, file));
const server = await startMock();
let child, browser, page, mainPage;
await writeFile(
	join(plugin, "data.json"),
	JSON.stringify({ url: server.url, username: "" }),
);
await writeFile(
	join(vault, ".obsidian/community-plugins.json"),
	JSON.stringify(["vault-content-sync"]),
);
await writeFile(
	join(profile, "obsidian.json"),
	JSON.stringify({
		vaults: { "1234567890abcdef": { path: vault, ts: Date.now(), open: true } },
	}),
);
const sharedNote =
	"# 合成测试笔记\n\n这里是正常编辑的笔记区域。\n\n## 今日安排\n\n- 核验两端内容\n- 在侧栏查看冲突\n- 保留本机 updated\n";
await writeFile(join(vault, "same.md"), sharedNote);
server.put("same.md", sharedNote);
const manifestPath = ".plain-sync/manifest.json";
const index = () => JSON.parse(server.files.get(manifestPath).body.toString());
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function port() {
	const s = net.createServer();
	s.listen(0, "127.0.0.1");
	await once(s, "listening");
	const p = s.address().port;
	await new Promise((r) => s.close(r));
	return p;
}
async function start() {
	const p = await port();
	child = spawn(
		"/Applications/Obsidian.app/Contents/MacOS/Obsidian",
		[`--user-data-dir=${profile}`, `--remote-debugging-port=${p}`],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	child.stdout.on("data", () => {});
	child.stderr.on("data", () => {});
	for (let i = 0; i < 120; i++) {
		if (child.exitCode !== null) throw new Error("Isolated Obsidian exited");
		try {
			browser = await chromium.connectOverCDP(`http://127.0.0.1:${p}`);
			page = browser
				.contexts()
				.flatMap((c) => c.pages())
				.find((p) => p.url().startsWith("app://obsidian.md"));
			if (page) break;
			await browser.close();
		} catch {}
		await sleep(250);
	}
	if (!page) throw new Error("No isolated Obsidian page");
	page.on("pageerror", (e) => errors.push(e.message));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(msg.text());
	});
	for (let i = 0; i < 120; i++) {
		for (const candidate of browser.contexts().flatMap((c) => c.pages())) {
			const trust = candidate.getByRole("button", {
				name: /trust author and enable plugins|信任作者.*启用|信任.*启用插件/i,
			});
			if (await trust.isVisible()) await trust.click();
		}
		if (i === 40)
			await page.evaluate(async (expected) => {
				if (app.vault.adapter.getBasePath() !== expected)
					throw new Error("Wrong test vault");
				await app.plugins.enablePluginAndSave("vault-content-sync");
			}, vault);

		if (
			await page.evaluate(
				() =>
					typeof app !== "undefined" &&
					Boolean(app?.plugins?.plugins?.["vault-content-sync"]?.host),
			)
		)
			break;
		await sleep(250);
	}
	assert.equal(
		await page.evaluate(() => app.vault.adapter.getBasePath()),
		vault,
	);
	if (
		!(await page.evaluate(() =>
			Boolean(app.plugins.plugins["vault-content-sync"]),
		))
	) {
		await page.screenshot({
			path: join(artifactRoot, "obsidian-boot-failure.png"),
		});
		console.log(
			JSON.stringify({ errors, body: await page.locator("body").innerText() }),
		);
		throw new Error("Plugin failed to load");
	}
	await page.waitForFunction(() => app.workspace.layoutReady);
	assert.equal(
		await page.evaluate(
			() => app.plugins.plugins["vault-content-sync"].host.settings.url,
		),
		server.url,
	);
}
async function stop() {
	if (browser) await browser.close().catch(() => {});
	if (child && child.exitCode === null) {
		const done = once(child, "exit");
		child.kill("SIGTERM");
		await done;
	}
	page = undefined;
	browser = undefined;
}
async function assertNoPlaintextPasswords() {
	const needles = [
		"vcs-e2e-first-input-6a9d",
		"vcs-e2e-only-remembered-47d631",
		"vcs-e2e-session-only-8912",
	].flatMap((value) => [Buffer.from(value), Buffer.from(value, "utf16le")]);
	async function walk(dir) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const file = join(dir, entry.name);
			if (entry.isDirectory()) await walk(file);
			else if (entry.isFile()) {
				const bytes = await readFile(file);
				assert.ok(
					needles.every((needle) => !bytes.includes(needle)),
					"Synthetic credential must not appear as plaintext in the isolated vault/profile",
				);
			}
		}
	}
	await walk(vault);
	await walk(profile);
}
async function confirmButton(name) {
	for (let i = 0; i < 100; i++) {
		for (const candidate of browser.contexts().flatMap((c) => c.pages())) {
			const button = candidate.getByRole("button", { name, exact: true });
			if (await button.isVisible()) {
				await button.click();
				return;
			}
		}
		await sleep(100);
	}
	throw new Error("Confirmation window not found");
}
async function menuAction(name) {
	await click("更多操作");
	await page.locator(".menu-item-title").filter({ hasText: name }).click();
}
async function click(name) {
	await page.getByRole("button", { name, exact: true }).click();
}
async function waitForSummary(writes, conflicts) {
	await page
		.getByText(`待同步 ${writes} · 冲突 ${conflicts}`, { exact: true })
		.waitFor();
}
async function refresh() {
	await click("刷新变更");
	await page.locator(".ocs-summary").waitFor();
}
async function submit(writes) {
	await click(writes ? `提交变更（${writes}）` : "提交云端索引");
	await confirmButton("提交");
}
async function open(checkProgress = false) {
	mainPage = page;
	await mainPage
		.locator('.side-dock-ribbon-action[aria-label="Vault Content Sync"]')
		.click();
	for (let i = 0; i < 100; i++) {
		const candidates = browser.contexts().flatMap((c) => c.pages());
		for (const candidate of candidates)
			if (await candidate.locator(".ocs-sidebar").count()) {
				page = candidate;
				break;
			}
		if (await page.locator(".ocs-sidebar").count()) break;
		await sleep(100);
	}

	assert.equal(
		await page.getByRole("button", { name: "测试连接", exact: true }).count(),
		0,
	);
	assert.equal(await page.locator(".ocs-conflict-detail").count(), 0);
	if (checkProgress) server.hooks.readDelay = 150;
	await click("刷新变更");
	if (checkProgress) {
		await page.waitForFunction(() =>
			document
				.querySelector(".ocs-status")
				?.textContent.includes("正在核验远端"),
		);
		assert.equal(await page.getByRole("progressbar").count(), 1);
		await page.screenshot({
			path: join(artifactRoot, "obsidian-progress.png"),
		});
		server.hooks.readDelay = 0;
	}
	await page.waitForFunction(
		() =>
			document.querySelector(".ocs-summary") &&
			!document.querySelector(".ocs-status")?.textContent.includes("正在"),
	);
}
try {
	await start();
	await page.evaluate(() => {
		app.setting.open();
		app.setting.openTabById("vault-content-sync");
	});
	let settingsPage;
	for (let i = 0; i < 100 && !settingsPage; i++) {
		for (const candidate of browser.contexts().flatMap((c) => c.pages())) {
			if (
				await candidate
					.getByPlaceholder("https://dav.example.com/notes/")
					.isVisible()
			)
				settingsPage = candidate;
		}
		if (!settingsPage) await sleep(100);
	}
	assert.ok(settingsPage, "Declarative settings must render in the host");
	const endpoint = settingsPage.getByPlaceholder(
		"https://dav.example.com/notes/",
	);
	assert.equal(await endpoint.inputValue(), server.url);
	await endpoint.fill("https://user:synthetic-secret@dav.example.test/notes/");
	assert.equal(await endpoint.getAttribute("aria-invalid"), "true");
	assert.equal(
		await page.evaluate(
			() => app.plugins.plugins["vault-content-sync"].host.settings.url,
		),
		server.url,
	);
	assert.equal(server.counters.propfind, 0);
	await endpoint.fill(server.url);
	await settingsPage.getByText("已保存。", { exact: true }).waitFor();
	assert.equal(server.counters.propfind, 0);
	assert.equal(server.counters.get, 0);
	assert.equal(server.counters.put, 0);
	assert.equal(server.counters.delete, 0);
	const password = settingsPage.locator('input[type="password"]');
	await password.fill("synthetic-session-password");
	assert.equal(
		await page.evaluate(
			() => app.plugins.plugins["vault-content-sync"].host.password,
		),
		"synthetic-session-password",
	);
	await page.evaluate(() =>
		app.plugins.plugins["vault-content-sync"].host.save(),
	);
	const savedSettings = JSON.parse(
		await readFile(join(plugin, "data.json"), "utf8"),
	);
	assert.deepEqual(savedSettings, {
		url: server.url,
		username: "",
		excludedFolders: [],
		passwordMode: "session",
		secretName: "",
		credentialScope: "",
	});
	const remember = settingsPage
		.locator(".setting-item")
		.filter({
			has: settingsPage.locator(".setting-item-name", {
				hasText: /^记住密码$/,
			}),
		})
		.locator(".checkbox-container");
	assert.equal(
		await settingsPage
			.getByRole("button", { name: "链接…", exact: true })
			.count(),
		0,
	);
	await password.fill("vcs-e2e-first-input-6a9d");
	assert.equal(await password.getAttribute("type"), "password");
	assert.deepEqual(
		await password.evaluate((el) =>
			["copy", "cut"].map((type) => {
				const e = new Event(type, { cancelable: true });
				el.dispatchEvent(e);
				return e.defaultPrevented;
			}),
		),
		[true, true],
	);
	await remember.click();
	console.log("E2E: remember clicked");
	await page.waitForFunction(
		() =>
			app.plugins.plugins["vault-content-sync"].host.settings.passwordMode ===
			"secret",
	);
	await password.fill("vcs-e2e-only-remembered-47d631");
	console.log("E2E: remembered password edited");
	await password.blur();
	console.log("E2E: remembered password blurred");
	await page.waitForFunction(() => {
		const h = app.plugins.plugins["vault-content-sync"].host;
		return (
			h.password === "vcs-e2e-only-remembered-47d631" &&
			app.secretStorage.getSecret(h.settings.secretName) ===
				"vcs-e2e-only-remembered-47d631"
		);
	});
	const rememberedName = await page.evaluate(
		() => app.plugins.plugins["vault-content-sync"].host.settings.secretName,
	);
	assert.match(rememberedName, /^vault-content-sync-/);
	assert.equal(
		await page.evaluate(
			() =>
				app.plugins.plugins["vault-content-sync"].host.password ===
				"vcs-e2e-only-remembered-47d631",
		),
		true,
	);
	await page.evaluate(() =>
		app.plugins.plugins["vault-content-sync"].host.save(),
	);
	const rememberedSettings = await readFile(join(plugin, "data.json"), "utf8");
	assert.ok(!rememberedSettings.includes("vcs-e2e-only-remembered-47d631"));
	assert.equal(JSON.parse(rememberedSettings).passwordMode, "secret");
	await settingsPage.screenshot({
		path: join(artifactRoot, "obsidian-remember-password.png"),
	});
	const settingNames = await page.evaluate(() => {
		const tab = app.setting.pluginTabs.find(
			(tab) => tab.id === "vault-content-sync",
		);
		return tab.settingItems.map((item) => ({
			name: item.name,
			aliases: item.aliases,
		}));
	});
	assert.ok(settingNames.some((item) => item.aliases?.includes("WebDAV")));
	assert.ok(settingNames.some((item) => item.aliases?.includes("password")));
	assert.deepEqual(
		settingNames.map((item) => item.name),
		["WebDAV 目录 URL", "用户名", "密码", "记住密码", "排除同步文件夹"],
		"Connection, credentials and folder exclusions are available in settings",
	);
	await settingsPage.screenshot({
		path: join(artifactRoot, "obsidian-settings.png"),
	});
	await page.evaluate(() => app.setting.close());
	await stop();
	await assertNoPlaintextPasswords();
	await start();
	assert.equal(
		await page.evaluate(
			() =>
				app.plugins.plugins["vault-content-sync"].host.password ===
				"vcs-e2e-only-remembered-47d631",
		),
		true,
		"Remembered secret survives real process restart",
	);
	// Verify real settings callbacks with a save fault, then a clear and restart.
	await page.evaluate(() => {
		app.setting.open();
		app.setting.openTabById("vault-content-sync");
		const p = app.plugins.plugins["vault-content-sync"];
		p.reviewSaveData = p.saveData;
		p.saveData = async () => {
			throw new Error("Synthetic save failure");
		};
	});
	let clearPage;
	for (let i = 0; i < 100 && !clearPage; i++) {
		for (const candidate of browser.contexts().flatMap((c) => c.pages()))
			if (await candidate.locator('input[type="password"]').isVisible())
				clearPage = candidate;
		if (!clearPage) await sleep(100);
	}
	assert.ok(clearPage, "Reopened settings must be visible");
	const clearSettings = clearPage.locator(".vertical-tab-content-container");
	const rememberRow = clearSettings.locator(".setting-item").filter({
		has: clearPage.locator(".setting-item-name", { hasText: /^记住密码$/ }),
	});
	await rememberRow.locator(".checkbox-container").click();
	await rememberRow.getByText("保存失败，请重试。", { exact: true }).waitFor();
	assert.equal(
		await rememberRow
			.locator(".checkbox-container")
			.evaluate((el) => el.classList.contains("is-enabled")),
		true,
	);
	await page.evaluate(() => {
		const p = app.plugins.plugins["vault-content-sync"];
		p.saveData = p.reviewSaveData;
		delete p.reviewSaveData;
	});
	const clearedPassword = clearSettings.locator('input[type="password"]');
	await clearedPassword.fill("");
	await clearedPassword.blur();
	await page.waitForFunction(
		() =>
			app.plugins.plugins["vault-content-sync"].host.settings.passwordMode ===
			"session",
	);
	await rememberRow
		.getByText("仅本次使用，重启后需重新填写。", { exact: true })
		.waitFor();
	await page.evaluate(() => app.setting.close());
	await stop();
	await start();
	assert.equal(
		await page.evaluate(
			() => app.plugins.plugins["vault-content-sync"].host.password,
		),
		"",
		"Cleared saved password must not return after restart",
	);
	await page.evaluate(async () => {
		const h = app.plugins.plugins["vault-content-sync"].host;
		await h.rememberPassword(false);
		h.password = "vcs-e2e-session-only-8912";
		await h.save();
	});
	assert.ok(
		!(await readFile(join(plugin, "data.json"), "utf8")).includes(
			"vcs-e2e-session-only-8912",
		),
	);
	await stop();
	await assertNoPlaintextPasswords();
	await start();
	assert.equal(
		await page.evaluate(
			() => app.plugins.plugins["vault-content-sync"].host.password,
		),
		"",
	);
	assert.equal(
		await page.evaluate(
			(name) => app.secretStorage.getSecret(name),
			rememberedName,
		),
		"",
		"Turning remember off clears the plugin-owned stored password",
	);
	assert.equal(server.counters.get, 0);
	assert.equal(server.counters.put, 0);
	await page.evaluate(async () => {
		const file = app.vault.getFileByPath("same.md");
		if (!file) throw new Error("Synthetic editor fixture missing");
		await app.workspace.getLeaf(false).openFile(file);
	});
	await open(true);
	// Incremental refresh transfers no unchanged bodies; full verification is explicit.

	const coldBodies = server.counters.bodies;
	await refresh();
	assert.equal(server.counters.bodies, coldBodies);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-incremental.png"),
	});
	server.put("same.md", sharedNote);
	await refresh();
	assert.equal(server.counters.bodies, coldBodies + 1);
	await menuAction("完整核验所有文件");
	await waitForSummary(0, 0);
	assert.equal(server.counters.bodies, coldBodies + 2);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-full-verification.png"),
	});
	await refresh();
	assert.equal(server.counters.bodies, coldBodies + 2);
	await page.evaluate(() => {
		app.plugins.plugins["vault-content-sync"].host.password =
			"synthetic-cache-invalidation";
	});
	await refresh();
	assert.equal(server.counters.bodies, coldBodies + 3);
	// Root authentication failures must replace old successful/unknown previews.
	const authBefore = { ...server.counters };
	await page.evaluate(() => {
		const h = app.plugins.plugins["vault-content-sync"].host;
		h.settings.username = "synthetic-user";
		h.clearCredentials();
	});
	await click("刷新变更");
	await page
		.locator(".ocs-status")
		.filter({ hasText: "尚未填写密码" })
		.waitFor();
	assert.equal(await page.locator(".ocs-row, .ocs-summary").count(), 0);
	assert.deepEqual(
		server.counters,
		authBefore,
		"Missing password performs no requests",
	);
	await page.evaluate(() => {
		app.plugins.plugins["vault-content-sync"].host.password =
			"synthetic-invalid";
	});
	server.hooks.unauthorized = "";
	await click("刷新变更");
	await page
		.locator(".ocs-status")
		.filter({ hasText: "认证失败（HTTP 401）" })
		.waitFor();
	assert.equal(await page.locator(".ocs-row, .ocs-summary").count(), 0);
	assert.equal(server.counters.put + server.counters.delete, 0);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-auth-failure.png"),
	});
	server.hooks.unauthorized = null;
	await page.evaluate(() => {
		const h = app.plugins.plugins["vault-content-sync"].host;
		h.settings.username = "";
		h.clearCredentials();
	});
	await refresh();
	server.hooks.unauthorized = "same.md";
	await menuAction("完整核验所有文件");
	await page
		.locator(".ocs-status")
		.filter({ hasText: "认证失败（HTTP 401）" })
		.waitFor();
	assert.equal(await page.locator(".ocs-row, .ocs-summary").count(), 0);
	server.hooks.unauthorized = null;
	await refresh();
	const configuration = await mainPage.evaluate(() => {
		const engine = app.plugins.plugins["vault-content-sync"].host.engine();
		return {
			dir: app.vault.configDir,
			local: engine.local.excludedRoots,
			remote: engine.remote.excludedRoots,
		};
	});
	assert.deepEqual(configuration.local, [configuration.dir]);
	assert.deepEqual(configuration.remote, [configuration.dir]);
	assert.equal((await readdir(vault)).includes(".plain-sync"), false);
	await click("提交云端索引");
	await confirmButton("取消");
	assert.equal((await readdir(vault)).includes(".plain-sync"), false);
	assert.equal(server.counters.put, 0);
	assert.equal(server.dirs.has(".plain-sync"), false);
	await submit(0);
	await waitForSummary(0, 0);
	assert.deepEqual(Object.keys(index().files), ["same.md"]);
	assert.equal(server.counters.put, 1);
	const baseline = await page.evaluate(async () => {
		const { journal } = app.plugins.plugins["vault-content-sync"].host.engine();
		return (await journal.load()).baseline;
	});
	assert.equal(
		baseline["same.md"],
		createHash("sha256").update(sharedNote).digest("hex"),
	);
	assert.equal(baseline["same.md"], index().files["same.md"].hash);
	await stop();
	await writeFile(
		join(vault, "same.md"),
		"local edit after adopting identical files",
	);
	const beforeRestart = { ...server.counters };
	server.hooks.failList = true;
	const paths = [];
	server.hooks.beforeGet = (path) => paths.push(path);
	await start();
	await open();
	await waitForSummary(1, 0);
	assert.deepEqual(paths, [manifestPath]);
	assert.equal(server.counters.propfind, beforeRestart.propfind);
	server.hooks.beforeGet = null;
	server.hooks.forbidden = manifestPath;
	await click("刷新变更");
	await page.locator(".ocs-status").filter({ hasText: "403" }).waitFor();
	assert.equal(await page.locator(".ocs-row, .ocs-summary").count(), 0);
	assert.equal(server.counters.put, beforeRestart.put);
	server.hooks.forbidden = null;
	await refresh();
	await waitForSummary(1, 0);
	await submit(1);
	await waitForSummary(0, 0);
	assert.equal(
		server.files.get("same.md").body.toString(),
		"local edit after adopting identical files",
	);
	console.log("E2E: bootstrapped shared index and published local edit");

	// A second client publishes ordinary files through the same manifest protocol.
	const otherVault = join(root, "other-vault");
	await mkdir(otherVault);
	const other = new core.PlainEngine(
		new core.LocalStore(otherVault),
		new core.WebDavStore({ url: server.url, commitAllowed: () => true }),
		otherVault,
	);
	async function syncOther() {
		const plan = await other.preview();
		assert.equal(
			plan.rows.some((row) => ["unknown", "conflict"].includes(row.kind)),
			false,
		);
		await other.run(plan);
	}
	await writeFile(join(otherVault, "conflict.md"), "remote choice");
	await writeFile(
		join(otherVault, "attachment.custom"),
		Buffer.from([0, 255, 10]),
	);
	await syncOther();
	await writeFile(join(vault, "conflict.md"), "local choice");
	await writeFile(join(vault, "upload.md"), "upload");
	const beforePreview = server.counters.put;
	await refresh();
	server.hooks.unauthorized = "conflict.md";
	await click("处理冲突：conflict.md");
	await page
		.locator(".ocs-status")
		.filter({ hasText: "认证失败（HTTP 401）" })
		.waitFor();
	assert.equal(await page.locator(".ocs-row, .ocs-summary").count(), 0);
	server.hooks.unauthorized = null;
	await refresh();

	await waitForSummary(2, 1);
	await page
		.getByRole("button", { name: "文件操作：conflict.md", exact: true })
		.press("Enter");
	await page
		.locator(".menu-item-title")
		.filter({ hasText: /^处理冲突$/ })
		.waitFor();
	assert.equal(
		await page
			.locator(".menu-item-title")
			.filter({ hasText: /^同步此文件$/ })
			.count(),
		0,
	);
	await page.keyboard.press("Escape");
	await page.screenshot({ path: join(artifactRoot, "obsidian-preview.png") });
	await click("筛选文件");
	const search = page.getByRole("textbox", {
		name: "筛选文件或路径",
		exact: true,
	});
	await search.fill("conflict");
	assert.equal(await page.locator(".ocs-row").count(), 1);
	await search.fill("missing-synthetic-path");
	assert.equal(await page.locator(".ocs-row").count(), 0);
	await search.fill("");
	await page.getByRole("combobox", { name: "显示范围" }).selectOption("equal");
	assert.equal(await page.locator(".ocs-filename").innerText(), "same.md");
	await page
		.getByRole("combobox", { name: "显示范围" })
		.selectOption("changes");
	await page.evaluate(() => {
		document.body.classList.remove("theme-dark");
		document.body.classList.add("theme-light");
	});
	await page.screenshot({ path: join(artifactRoot, "obsidian-light.png") });
	await page.evaluate(() => {
		document.body.classList.remove("theme-light");
		document.body.classList.add("theme-dark");
	});
	await page.screenshot({ path: join(artifactRoot, "obsidian-dark.png") });
	await page.setViewportSize({ width: 560, height: 700 });
	assert.equal(
		await page
			.locator(".ocs-content")
			.evaluate((el) => el.scrollWidth <= el.clientWidth),
		true,
	);
	await page.screenshot({ path: join(artifactRoot, "obsidian-narrow.png") });
	await page.setViewportSize({ width: 900, height: 700 });
	await click("处理冲突：conflict.md");
	await page
		.getByRole("region", { name: "本地与远端差异", exact: true })
		.waitFor();
	assert.equal(await page.locator(".ocs-comparison-modal").count(), 0);
	assert.equal(
		await page.evaluate(
			() =>
				app.workspace.getLeavesOfType("vault-content-sync-comparison").length,
		),
		1,
	);
	assert.equal(
		await page.evaluate(
			() =>
				app.workspace
					.getLeavesOfType("vault-content-sync-comparison")[0]
					.getRoot() === app.workspace.rootSplit,
		),
		true,
	);
	assert.deepEqual(
		await page.evaluate(() =>
			app.workspace
				.getLeavesOfType("vault-content-sync-comparison")[0]
				.view.getState(),
		),
		{},
	);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-comparison.png"),
	});
	await page.evaluate(() => {
		document.body.classList.remove("theme-dark");
		document.body.classList.add("theme-light");
	});
	await page.screenshot({
		path: join(artifactRoot, "obsidian-comparison-light.png"),
	});
	await page.setViewportSize({ width: 560, height: 700 });
	assert.equal(
		await page
			.locator(".ocs-comparison-view")
			.evaluate((el) => el.scrollWidth <= el.clientWidth),
		true,
	);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-comparison-narrow.png"),
	});
	await page.setViewportSize({ width: 900, height: 700 });
	await page.evaluate(() => {
		document.body.classList.remove("theme-light");
		document.body.classList.add("theme-dark");
	});

	const changedLine = (side) =>
		page.locator(`.ocs-diff-block .ocs-diff-cell.is-${side} code`).first();
	assert.equal(await changedLine("local").innerText(), "local choice");
	assert.equal(await changedLine("remote").innerText(), "remote choice");
	assert.equal(await page.locator(".ocs-compare-extras").count(), 0);
	assert.equal(
		await page
			.getByRole("button", { name: "提交结果", exact: true })
			.isDisabled(),
		true,
	);
	await click("查看差异：upload.md");
	await page.locator('textarea[aria-label="本地内容"]').waitFor();
	assert.equal(
		await page.getByLabel("本地内容", { exact: true }).inputValue(),
		"upload",
	);
	assert.equal(
		await page.evaluate(
			() =>
				app.workspace.getLeavesOfType("vault-content-sync-comparison").length,
		),
		1,
	);
	// A slow earlier request cannot overwrite a later selection or steal focus.
	server.hooks.readDelay = 150;
	await click("处理冲突：conflict.md");
	await click("查看差异：upload.md");
	await page.getByLabel("本地内容", { exact: true }).waitFor();
	await search.focus();
	await sleep(350);
	assert.equal(
		await page.locator(".ocs-compare-path").innerText(),
		"upload.md",
	);
	assert.equal(
		await search.evaluate((el) => el === document.activeElement),
		true,
	);
	server.hooks.readDelay = 0;

	await waitForSummary(2, 1);
	await click("提交变更（2）");
	await confirmButton("取消");
	assert.equal(server.counters.put, beforePreview);
	await submit(2);
	await waitForSummary(0, 1);
	assert.equal(server.files.get("upload.md").body.toString(), "upload");
	assert.deepEqual(
		await readFile(join(vault, "attachment.custom")),
		Buffer.from([0, 255, 10]),
	);

	await click("处理冲突：conflict.md");
	await click("采用远端这段");
	await click("提交结果");
	await waitForSummary(0, 0);
	assert.equal(
		await readFile(join(vault, "conflict.md"), "utf8"),
		"remote choice",
	);

	// Establish a synthetic shared baseline through the same native controls.
	const mergeNote = (time, body) => `---\nupdated: ${time}\n---\n${body}`;

	await writeFile(join(vault, "merge.md"), mergeNote("local", "a\r\nb\n"));
	await refresh();
	await submit(1);
	await waitForSummary(0, 0);
	async function diverge(local, remote) {
		await syncOther();
		await writeFile(join(vault, "merge.md"), local);
		await writeFile(join(otherVault, "merge.md"), remote);
		await syncOther();
		const beforeInspect = server.counters.put;
		await refresh();
		await waitForSummary(0, 1);
		await click("处理冲突：merge.md");
		await page.locator(".ocs-diff-block").first().waitFor();
		assert.equal(server.counters.put, beforeInspect);
	}
	await diverge(mergeNote("local2", "A\r\nb\n"), "a\r\nB\n");
	await page.locator(".ocs-compare-extras > summary").click();
	const shared = page.getByLabel("共同版本", { exact: true });
	assert.equal(await shared.inputValue(), "a\nb\n");
	assert.equal(await shared.getAttribute("readonly"), "");
	await click("手动编辑");
	assert.equal(
		await page.getByLabel("合并结果", { exact: true }).inputValue(),
		"A\nB\n",
	);
	await click("提交结果");
	await waitForSummary(0, 0);
	assert.equal(
		await readFile(join(vault, "merge.md"), "utf8"),
		mergeNote("local2", "A\r\nB\n"),
	);
	assert.equal(server.files.get("merge.md").body.toString(), "A\r\nB\n");
	await page.screenshot({ path: join(artifactRoot, "obsidian-merged.png") });

	await diverge(mergeNote("local3", "L\r\nB\n"), "R\r\nB\n");
	assert.equal(await changedLine("local").innerText(), "L");
	assert.equal(await changedLine("remote").innerText(), "R");
	assert.equal(
		await page
			.getByRole("button", { name: "提交结果", exact: true })
			.isDisabled(),
		true,
	);
	assert.equal(
		await readFile(join(vault, "merge.md"), "utf8"),
		mergeNote("local3", "L\r\nB\n"),
	);
	assert.equal(server.files.get("merge.md").body.toString(), "R\r\nB\n");
	await page.screenshot({
		path: join(artifactRoot, "obsidian-merge-conflict.png"),
	});

	await click("全部用远端");
	await click("提交结果");
	await waitForSummary(0, 0);
	assert.equal(
		await readFile(join(vault, "merge.md"), "utf8"),
		mergeNote("local3", "R\r\nB\n"),
	);

	await diverge(mergeNote("local4", "RECOVER\r\nB\n"), "R\r\nRECOVERED\n");
	let mergeUploads = 0;
	server.hooks.beforeCommit = async ({ path }) => {
		if (path === "merge.md" && ++mergeUploads === 1)
			server.hooks.loseResponse = true;
	};
	await click("手动编辑");
	await click("提交结果");
	await page.locator(".ocs-resolution-status.is-error").waitFor();
	assert.equal(mergeUploads, 1);
	assert.ok(index().pending["merge.md"]);
	await stop();
	await start();
	await open();
	await menuAction("恢复未完成的提交");
	await confirmButton("开始恢复");
	await waitForSummary(0, 0);
	assert.equal(mergeUploads, 1);
	assert.deepEqual(index().pending, {});
	server.hooks.beforeCommit = null;
	assert.equal(
		await readFile(join(vault, "merge.md"), "utf8"),
		mergeNote("local4", "RECOVER\r\nRECOVERED\n"),
	);
	assert.equal(
		server.files.get("merge.md").body.toString(),
		"RECOVER\r\nRECOVERED\n",
	);
	await page.screenshot({ path: join(artifactRoot, "obsidian-recovered.png") });
	// Presentation fallback and stale reads use synthetic files only.
	await writeFile(join(vault, "large.md"), "local\n".repeat(1100));
	await writeFile(join(otherVault, "large.md"), "remote\n".repeat(1100));
	await syncOther();
	await refresh();
	const beforeDisplay = { ...server.counters };
	await click("处理冲突：large.md");
	await page.locator(".ocs-raw-columns").waitFor();
	assert.equal(
		await page.getByLabel("本地内容", { exact: true }).inputValue(),
		"local\n".repeat(1100),
	);
	assert.equal(
		await page.getByLabel("远端内容", { exact: true }).inputValue(),
		"remote\n".repeat(1100),
	);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-comparison-limited.png"),
	});
	await writeFile(join(vault, "large.md"), "changed since preview");
	await click("处理冲突：large.md");
	await page
		.locator(".ocs-compare-notice.is-error")
		.filter({ hasText: "内容已变化" })
		.waitFor();
	assert.equal(
		await page.locator(".ocs-diff-table, .ocs-raw-columns").count(),
		0,
	);
	assert.equal(server.counters.put, beforeDisplay.put);
	assert.equal(server.counters.delete, beforeDisplay.delete);
	await page.screenshot({
		path: join(artifactRoot, "obsidian-comparison-stale.png"),
	});
	assert.equal(server.counters.propfind, beforeRestart.propfind);
	assert.deepEqual(errors, []);
	const result = {
		passed: true,
		root,
		vault,
		pluginId: "vault-content-sync",
		restartReads: paths,
		checks: [
			"declarative settings render and are indexed with English search aliases",
			"invalid endpoint is not saved; default session password never persists",
			"single masked password field and remember toggle; copy/cut blocked; editing saves on blur; encrypted host storage and real restart recovery",
			"session mode clears the plugin-owned saved value and loses its temporary password after restart",
			"failed credential config save keeps committed toggle; explicitly clearing saved password survives restart; comparison 401 clears sidebar plan",
			"isolated vault/profile contain neither UTF-8 nor UTF-16 plaintext test passwords after process exit",
			"missing password sends no requests; root and mid-read HTTP 401 clear stale previews without unknown-file floods or writes",
			"settings create no WebDAV requests",
			"incremental reuse, changed versions, explicit full verification and credential invalidation",
			"matching files can establish the remote index and a local shared baseline",
			"after restart a single manifest GET identifies one local edit without listing directories",
			"an inaccessible index invalidates the preview without writes",
			"a second client publishes an attachment and an independent conflict",
			"live read progress, filename search and status filters",
			"light and dark themes, narrow layout without horizontal overflow",
			"preview creates no metadata",
			"host configuration directory is excluded on both sides",
			"native preview and execute controls",
			"cancel confirmation produces zero writes",
			"main editor comparison tab, aligned diff, lazy shared version, empty persisted view state",
			"keyboard file menus, stale comparison responses preserve selection and focus",
			"bounded highlighting falls back to complete raw text and rejects stale reads",
			"attachment bytes",
			"explicit conflict resolution",
			"native text merge: adjacent replacements, exact mixed endings, local updated",
			"overlapping edits require a choice before submission",
			"lost merge response visible error",
			"real process restart and idempotent merged-target recovery",
		],
		errors,
		requests: server.counters,
	};
	await writeFile(
		join(artifactRoot, "obsidian-e2e.json"),
		JSON.stringify(result, null, 2),
	);
	console.log(JSON.stringify(result, null, 2));
} catch (error) {
	console.error("E2E failure:", error);
	if (page) {
		await page
			.screenshot({
				path: join(artifactRoot, "obsidian-failure.png"),
				timeout: 5000,
			})
			.catch(() => {});
		console.log(
			JSON.stringify({
				errors,
				body: await page
					.locator("body")
					.innerText({ timeout: 5000 })
					.catch(() => "Unavailable"),
			}),
		);
	}
	throw error;
} finally {
	await stop();
	await server.stop();
}
