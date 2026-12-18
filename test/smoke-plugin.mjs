#!/usr/bin/env node
// Real headless Chrome smoke test of the page plugin pipeline: the loader (src/main/pluginLoader.ts), the host
// (src/main/pluginHost.ts), page runs (src/main/pageRuns.ts) and the item store (src/main/store.ts), against a
// local fixture site on 127.0.0.1. No network beyond loopback. Uses the built package in dist/ (`npm run smoke`
// builds it first). Exits 77 when this machine has no Chrome for GlassTab to find (the gate reports a skip).
//
// It checks that an empty home loads no plugins, that `--plugins-dir examples` loads the reference example and
// nothing else, that a broken plugin beside it is isolated into a diagnostic, then runs the example's
// `collect_headings` action through PageRuns on a real tab, waits for it, and reads the saved item back from the
// store. Chrome is closed in `finally`.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = new URL("../dist/", import.meta.url);
const examples = fileURLToPath(new URL("../examples/", import.meta.url));

async function load(path) {
	return import(new URL(path, dist).href);
}

const { ChromeRefused, closeChrome, findChrome, killChrome, startChrome } =
	await load("main/chrome.js");
const { PageControls } = await load("main/pageControl.js");
const { profileDir } = await load("main/profiles.js");
const { Tabs } = await load("main/tabs.js");
const { PluginHost, browserTabPort } = await load("main/pluginHost.js");
const { PageRuns, browserRunTabs } = await load("main/pageRuns.js");
const { ItemStore } = await load("main/store.js");
const { itemsDir, runsDir, pluginsDir } = await load("main/state.js");

const SKIP = 77;

function sleep(ms) {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

async function until(what, check, ms = 10_000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(100);
	}
}

const PAGE = `<!doctype html>
<html><head><title>Plugin fixture</title><meta name="description" content="A page for the plugin smoke test."></head>
<body>
<h1>Plugin fixture</h1>
<h2>First section</h2>
<p>Some text.</p>
<h2>Second section</h2>
<h3>A detail</h3>
</body></html>`;

function serve() {
	const server = createServer(function handle(req, res) {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(PAGE);
		} else {
			res.writeHead(404);
			res.end();
		}
	});
	return new Promise(function listening(resolve) {
		server.listen(0, "127.0.0.1", function ready() {
			const address = server.address();
			resolve({ server, origin: `http://127.0.0.1:${address.port}` });
		});
	});
}

const home = mkdtempSync(join(tmpdir(), "glasstab-smoke-plugin-"));
const results = [];

async function step(name, work) {
	const started = Date.now();
	await work();
	results.push(name);
	process.stdout.write(`  ok  ${name} (${Date.now() - started} ms)\n`);
}

let found;
try {
	found = await findChrome({ state: home, env: process.env });
} catch (error) {
	rmSync(home, { recursive: true, force: true });
	if (error instanceof ChromeRefused) {
		process.stdout.write(`no Chrome on this machine: ${error.message}\n`);
		process.exit(SKIP);
	}
	throw error;
}

const { server, origin } = await serve();
const profile = profileDir(home);
const logs = [];
function log(line) {
	logs.push(line);
}
let chrome = null;
let tabs = null;
let controls = null;
let runs = null;
let failed = false;
try {
	process.stdout.write(`smoke-plugin: ${found.source} Chrome, fixture on ${origin}\n`);
	const store = new ItemStore(itemsDir(home), { log });
	const fakeTabs = {
		info() {
			throw new Error("no tabs in this check");
		},
	};

	await step("an empty home loads zero plugins", async function empty() {
		const host = await PluginHost.load({ home, tabs: fakeTabs, items: store, log });
		assert.equal(host.listPlugins().length, 0);
		assert.equal(host.listActions().length, 0);
		assert.deepEqual(host.getDiagnostics(), []);
		mkdirSync(pluginsDir(home), { recursive: true });
		const again = await PluginHost.load({ home, tabs: fakeTabs, items: store, log });
		assert.equal(again.listPlugins().length, 0);
		assert.deepEqual(again.getDiagnostics(), []);
	});

	await step("--plugins-dir examples loads the example and only it", async function example() {
		const host = await PluginHost.load({
			home,
			pluginsDirs: [examples],
			tabs: fakeTabs,
			items: store,
			log,
		});
		assert.deepEqual(
			host.listPlugins().map((p) => p.id),
			["hello-plugin"],
		);
		assert.deepEqual(
			host.listActions().map((a) => `${a.plugin}.${a.action}`),
			["hello-plugin.collect_headings"],
		);
		assert.equal(
			host.getDiagnostics().filter((d) => d.level === "error").length,
			0,
			JSON.stringify(host.getDiagnostics()),
		);
	});

	const extra = join(home, "extra-plugins");
	await step("a broken plugin beside it is isolated", async function broken() {
		mkdirSync(join(extra, "broken"), { recursive: true });
		writeFileSync(join(extra, "broken", "index.mjs"), "throw new Error('broken on purpose');\n");
		cpSync(join(examples, "hello-plugin"), join(extra, "hello-copy"), { recursive: true });
		const host = await PluginHost.load({
			home,
			pluginsDirs: [examples, extra],
			tabs: fakeTabs,
			items: store,
			log,
		});
		assert.deepEqual(
			host.listPlugins().map((p) => p.id),
			["hello-plugin"],
		);
		const errors = host.getDiagnostics().filter((d) => d.level === "error");
		assert.equal(errors.length, 2, JSON.stringify(errors));
		assert.match(errors[0].message, /broken on purpose/);
		assert.match(errors[1].message, /already loaded/);
	});

	chrome = await startChrome({ chrome: found.path, profile, headless: true, log });
	controls = new PageControls({ state: home, log });
	tabs = new Tabs({ state: home, hooks: controls.hooks(), pollMs: 0, log });
	controls.bind(tabs);
	await tabs.connect({ cdp: chrome.cdp, port: chrome.port }, { tabs: [], focused: null }, true);

	const host = await PluginHost.load({
		home,
		pluginsDirs: [examples],
		tabs: browserTabPort(tabs, controls),
		items: store,
		progress(runId, n, label) {
			runs?.progress(runId, n, label);
		},
		log,
	});
	runs = new PageRuns(browserRunTabs(tabs), host, { dir: runsDir(home), log });
	runs.boot();

	let tabId = "";
	await step("open a tab on the fixture", async function open() {
		const tab = await tabs.open(`${origin}/`);
		tabId = tab.id;
		await until("the tab's control", () => {
			try {
				return controls.control(tabId);
			} catch {
				return null;
			}
		});
		await until("the page to load", () => tabs.get(tabId).title === "Plugin fixture");
	});

	let itemId = "";
	await step("run collect_headings through PageRuns", async function run() {
		const started = runs.startRun({
			plugin: "hello-plugin",
			action: "collect_headings",
			input: {},
			tabId,
		});
		assert.equal(started.status, "queued");
		const done = await runs.waitForRun(started.id, 30_000);
		assert.equal(done.status, "completed", done.reason);
		assert.equal(done.tabId, tabId);
		assert.equal(done.openedTab, false);
		assert.equal(done.result.title, "Plugin fixture");
		assert.equal(done.result.headings, 4);
		assert.equal(done.items.length, 1);
		assert.deepEqual(
			done.steps.map((s) => s.n),
			[2, 3, 4],
		);
		itemId = done.items[0];
		assert.match(itemId, /^hello-plugin\/pages\//);
		const listed = runs.listRuns({ plugin: "hello-plugin" });
		assert.equal(listed[0].id, started.id);
		assert.equal(listed[0].status, "completed");
	});

	await step("the saved item is readable from the store", async function read() {
		const found = store.readItem(itemId);
		assert.ok(found, `no item ${itemId}`);
		assert.equal(found.record.title, "Plugin fixture");
		assert.equal(found.record.kind, "files");
		assert.equal(found.record.sourceUrl, `${origin}/`);
		assert.deepEqual(
			found.record.files.map((f) => f.path),
			["summary.md", "page.json"],
		);
		const page = JSON.parse(readFileSync(store.filePath(itemId, "page.json"), "utf8"));
		assert.deepEqual(
			page.headings.map((h) => h.text),
			["Plugin fixture", "First section", "Second section", "A detail"],
		);
		const summary = readFileSync(store.filePath(itemId, "summary.md"), "utf8");
		assert.match(summary, /^# Plugin fixture/);
		assert.match(summary, /A page for the plugin smoke test\./);
		assert.equal(store.listItems({ plugin: "hello-plugin" })[0].id, itemId);
	});

	await step("bad input is refused before the run starts", async function refused() {
		assert.throws(
			() =>
				runs.startRun({
					plugin: "hello-plugin",
					action: "collect_headings",
					input: { maxHeadings: 0 },
					tabId,
				}),
			/maxHeadings: at least 1/,
		);
		assert.throws(
			() => runs.startRun({ plugin: "missing", action: "collect_headings", tabId }),
			/no page plugin missing/,
		);
	});

	process.stdout.write(`smoke-plugin: ${results.length} checks passed\n`);
} catch (error) {
	failed = true;
	process.stderr.write(
		`smoke-plugin: FAILED: ${error instanceof Error ? error.stack : String(error)}\n`,
	);
	if (logs.length) process.stderr.write(`log:\n${logs.slice(-30).join("\n")}\n`);
} finally {
	await runs?.dispose().catch(() => {});
	await controls?.dispose().catch(() => {});
	tabs?.dispose();
	if (chrome) {
		const closed = await closeChrome(chrome.cdp, profile, 10_000).catch(() => false);
		if (!closed) killChrome(profile);
	}
	server.close();
	rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
