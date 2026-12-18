#!/usr/bin/env node
// Real headless Chrome smoke test of the page engine (src/main/pageControl.ts) against a local fixture site on
// 127.0.0.1. No network beyond loopback. Uses the built package in dist/ (run `npm run build` first; `npm run
// smoke` does). Exits 77 when this machine has no Chrome for GlassTab to find (the gate reports a skip).
//
// It opens a tab, navigates, snapshots, clicks, fills, presses keys, evaluates, takes a screenshot, reads the
// console and the network with a masked response body, lists frames, answers a dialog, captures a download,
// reads and writes localStorage, sessionStorage, IndexedDB and Cache Storage, checks that cookies are refused by
// default and work when allowed, uploads staged base64 files, refuses a host path by default and takes one inside
// an --upload-dir, and records a person's steps with the password masked. Chrome is closed in `finally`.

import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dist = new URL("../dist/", import.meta.url);

async function load(path) {
	return import(new URL(path, dist).href);
}

const { ChromeRefused, closeChrome, findChrome, killChrome, startChrome } =
	await load("main/chrome.js");
const { PageControls } = await load("main/pageControl.js");
const { profileDir } = await load("main/profiles.js");
const { Tabs } = await load("main/tabs.js");
const { BrowserError } = await load("domain/browser.js");

const SKIP = 77;
// A value typed into a password field: it must never reach a recording.
const TYPED = ["smoke", "hidden", "4417"].join("-");
const BODY_VALUE = ["api", "value", "8823"].join("-");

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

async function refused(work, pattern) {
	await assert.rejects(work, function check(error) {
		assert.ok(error instanceof BrowserError, `expected a BrowserError, got ${error}`);
		assert.equal(error.code, "refused", error.message);
		assert.match(error.message, pattern);
		return true;
	});
}

const PAGE = `<!doctype html>
<html><head><title>GlassTab smoke</title></head>
<body>
<h1>Smoke fixture</h1>
<button id="count" onclick="window.clicks = (window.clicks || 0) + 1; console.log('clicked ' + window.clicks)">Count</button>
<label>Name <input id="name" type="text"></label>
<label>Secret <input id="pw" type="password" autocomplete="current-password"></label>
<select id="pick" aria-label="Pick"><option value="a">Alpha</option><option value="b">Beta</option></select>
<button id="alert" onclick="window.answer = confirm('Proceed?')">Ask</button>
<button id="send" onclick="fetch('/api/data', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: 'hello', auth_token: '${BODY_VALUE}' }) })">Send</button>
<a id="dl" href="/file.txt" download>Download file</a>
<input id="up" type="file" multiple aria-label="Files">
<iframe src="/frame" title="inner"></iframe>
<script>
window.addEventListener("keydown", function (e) { if (e.key === "Enter") window.entered = true; });
fetch("/api/data").then(function (r) { return r.json(); });
</script>
</body></html>`;

const FRAME = "<!doctype html><title>inner</title><p>Inner frame</p>";

function serve() {
	const server = createServer(function handle(req, res) {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/") {
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"set-cookie": "smoke_sid=abc123; Path=/; HttpOnly",
			});
			res.end(PAGE);
		} else if (url.pathname === "/frame") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(FRAME);
		} else if (url.pathname === "/api/data") {
			let body = "";
			req.on("data", function chunk(c) {
				body += c;
			});
			req.on("end", function done() {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, echo: body.length, auth_token: BODY_VALUE }));
			});
		} else if (url.pathname === "/file.txt") {
			res.writeHead(200, {
				"content-type": "text/plain",
				"content-disposition": 'attachment; filename="file.txt"',
			});
			res.end("downloaded bytes\n");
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

function refFor(snapshot, pattern) {
	const line = snapshot.split("\n").find(function matches(l) {
		return pattern.test(l);
	});
	assert.ok(line, `no line matches ${pattern} in:\n${snapshot}`);
	const ref = /\[ref=([^\]]+)\]/.exec(line)?.[1];
	assert.ok(ref, `no ref on ${line}`);
	return ref;
}

const home = mkdtempSync(join(tmpdir(), "glasstab-smoke-"));
const results = [];

async function step(name, work) {
	const started = Date.now();
	await work();
	results.push(name);
	process.stdout.write(`  ok  ${name} (${Date.now() - started} ms)\n`);
}

let chrome = null;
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
let tabs = null;
const registries = [];
let failed = false;
try {
	process.stdout.write(`smoke: ${found.source} Chrome, fixture on ${origin}\n`);
	chrome = await startChrome({
		chrome: found.path,
		profile,
		headless: true,
		log(line) {
			logs.push(line);
		},
	});
	const controls = new PageControls({ state: home, log: (line) => logs.push(line) });
	registries.push(controls);
	const hooks = controls.hooks();
	tabs = new Tabs({
		state: home,
		hooks: {
			attached(tab) {
				for (const r of registries) r.hooks().attached?.(tab);
			},
			detached(tab, reason) {
				for (const r of registries) r.hooks().detached?.(tab, reason);
			},
			released(tab) {
				for (const r of registries) r.hooks().released?.(tab);
			},
		},
		pollMs: 0,
		log(line) {
			logs.push(line);
		},
	});
	void hooks;
	controls.bind(tabs);
	await tabs.connect({ cdp: chrome.cdp, port: chrome.port }, { tabs: [], focused: null }, true);

	let id = "";
	let snap = "";
	await step("open a tab and navigate", async function open() {
		const tab = await tabs.open("about:blank");
		id = tab.id;
		await until("the tab's control", () => {
			try {
				return controls.control(id);
			} catch {
				return null;
			}
		});
		const nav = await controls.control(id).navigate({ to: "url", url: `${origin}/` });
		assert.equal(nav.outcome, "done");
		await until("the page to load", () => tabs.get(id).title === "GlassTab smoke");
		const state = await controls.control(id).state();
		assert.equal(state.url, `${origin}/`);
		assert.equal(state.debugger, "attached");
		assert.ok(state.viewport.width > 0);
	});

	await step("snapshot with refs", async function snapshot() {
		const result = await controls.control(id).snapshot({});
		snap = result.snapshot;
		assert.match(snap, /heading "Smoke fixture"/);
		assert.match(snap, /button "Count" \[ref=/);
		assert.match(snap, /textbox "Name"/);
	});

	await step("click, fill, press, select", async function act() {
		const control = controls.control(id);
		await control.action({ action: "click", ref: refFor(snap, /button "Count"/) });
		const clicks = await control.evaluate("window.clicks");
		assert.equal(clicks.value, 1);
		await control.action({ action: "fill", ref: refFor(snap, /textbox "Name"/), text: "Ada" });
		assert.equal((await control.evaluate("document.querySelector('#name').value")).value, "Ada");
		await control.action({ action: "press", key: "Enter" });
		assert.equal((await control.evaluate("window.entered === true")).value, true);
		await control.action({
			action: "select",
			ref: refFor(snap, /combobox "Pick"/),
			values: ["Beta"],
		});
		assert.equal((await control.evaluate("document.querySelector('#pick').value")).value, "b");
		const after = await control.snapshot({});
		assert.match(after.snapshot, /textbox "Name"[^\n]*value="Ada"/);
	});

	await step("evaluate and screenshot", async function look() {
		const control = controls.control(id);
		const sum = await control.evaluate("Promise.resolve(20 + 22)");
		assert.equal(sum.value, 42);
		const thrown = await control.evaluate("(() => { throw new Error('boom') })()");
		assert.match(String(thrown.exception), /boom/);
		const shot = await control.screenshot({});
		assert.equal(shot.mimeType, "image/jpeg");
		assert.equal(shot.blank, false);
		assert.ok(shot.width > 0 && shot.height > 0);
	});

	await step("console and network with a masked body", async function logsRead() {
		const consoleRead = await until("the click's console line", () => {
			const read = controls.console(id, { text: "clicked" });
			return read.entries.length > 0 ? read : null;
		});
		assert.match(consoleRead.entries[0].text, /clicked 1/);
		const entry = await until("the fetch", () =>
			controls
				.network(id, { text: "/api/data" })
				.entries.find((e) => e.method === "GET" && e.finished),
		);
		const body = await controls.responseBody(id, entry.id);
		assert.match(body.text, /"ok": ?true/);
		assert.ok(!body.text.includes(BODY_VALUE), "the token in the body is masked");
		assert.ok(body.masked >= 1);
	});

	await step("frames", async function frames() {
		const list = controls.frames(id);
		assert.ok(list.length >= 2, `frames: ${JSON.stringify(list)}`);
		assert.ok(list.some((f) => String(f.url).endsWith("/frame")));
	});

	await step("answer a dialog", async function dialog() {
		const control = controls.control(id);
		const result = await control.action({ action: "click", ref: refFor(snap, /button "Ask"/) });
		assert.equal(result.dialog?.type, "confirm");
		assert.equal(controls.dialog(id)?.message, "Proceed?");
		await controls.answerDialog(id, true);
		await until("the answer", async () => (await control.evaluate("window.answer")).value === true);
	});

	await step("capture a download", async function download() {
		const control = controls.control(id);
		await control.action({ action: "click", ref: refFor(snap, /link "Download file"/) });
		const done = await until("the download", () =>
			controls.downloads(id).find((d) => d.state === "done"),
		);
		assert.equal(done.name, "file.txt");
		const file = await controls.downloadFile(id, done.id);
		assert.equal(Buffer.from(file.data, "base64").toString("utf8"), "downloaded bytes\n");
	});

	await step("local and session storage", async function webStorage() {
		await controls.writeStorage(id, { store: "local", operation: "set", key: "k1", value: "v1" });
		await controls.writeStorage(id, { store: "session", operation: "set", key: "s1", value: "w1" });
		const local = await controls.readStorage(id, { store: "local", key: "k1" });
		assert.deepEqual(local.value, { key: "k1", value: "v1" });
		const session = await controls.readStorage(id, { store: "session" });
		assert.ok(session.value.entries.some((e) => e.key === "s1" && e.value === "w1"));
		await controls.writeStorage(id, { store: "local", operation: "delete", key: "k1" });
		const gone = await controls.readStorage(id, { store: "local", key: "k1" });
		assert.equal(gone.value.value, null);
	});

	await step("IndexedDB", async function indexedDb() {
		const control = controls.control(id);
		await control.evaluate(
			"new Promise((ok, no) => { const r = indexedDB.open('smoke', 1); r.onupgradeneeded = () => r.result.createObjectStore('items'); r.onsuccess = () => { r.result.close(); ok(true); }; r.onerror = () => no(r.error); })",
		);
		const dbs = await controls.readStorage(id, { store: "indexeddb" });
		assert.ok(dbs.value.entries.some((d) => d.name === "smoke"));
		await controls.writeStorage(id, {
			store: "indexeddb",
			operation: "set",
			name: "smoke",
			key: "items",
			recordKey: "one",
			value: JSON.stringify({ n: 1 }),
		});
		const stores = await controls.readStorage(id, { store: "indexeddb", name: "smoke" });
		assert.deepEqual(stores.value.stores, ["items"]);
		const rows = await controls.readStorage(id, {
			store: "indexeddb",
			name: "smoke",
			key: "items",
		});
		assert.deepEqual(rows.value.entries, [{ key: "one", value: { n: 1 } }]);
		const one = await controls.readStorage(id, {
			store: "indexeddb",
			name: "smoke",
			key: "items",
			recordKey: "one",
		});
		assert.deepEqual(one.value.value, { n: 1 });
	});

	await step("Cache Storage", async function cacheStorage() {
		const control = controls.control(id);
		await control.evaluate(
			"caches.open('smoke-cache').then((c) => c.put('/cached', new Response('cached text', { headers: { 'content-type': 'text/plain' } })))",
		);
		const names = await controls.readStorage(id, { store: "caches" });
		assert.ok(names.value.entries.includes("smoke-cache"));
		const entries = await controls.readStorage(id, { store: "caches", name: "smoke-cache" });
		assert.ok(entries.value.entries.some((e) => e.url.endsWith("/cached")));
		const hit = await controls.readStorage(id, {
			store: "caches",
			name: "smoke-cache",
			key: `${origin}/cached`,
		});
		assert.equal(Buffer.from(hit.value.data, "base64").toString("utf8"), "cached text");
		await controls.writeStorage(id, { store: "caches", operation: "delete", name: "smoke-cache" });
		const after = await controls.readStorage(id, { store: "caches" });
		assert.ok(!after.value.entries.includes("smoke-cache"));
	});

	await step("cookies refused by default", async function cookiesRefused() {
		await refused(controls.readStorage(id, { store: "cookies" }), /--allow-cookies/);
		await refused(
			controls.writeStorage(id, {
				store: "cookies",
				operation: "set",
				cookie: { name: "x", value: "y" },
			}),
			/GLASSTAB_ALLOW_COOKIES=1/,
		);
		await refused(controls.cdp(id, "Network.getCookies", {}), /--allow-cookies/);
		await refused(controls.cdp(id, "Storage.getCookies", {}), /--allow-cookies/);
		const ok = await controls.cdp(id, "Runtime.evaluate", {
			expression: "1 + 1",
			returnByValue: true,
		});
		assert.equal(ok.value.result.value, 2);
	});

	await step("cookies with --allow-cookies", async function cookiesAllowed() {
		const allowed = new PageControls({
			state: join(home, "allowed"),
			policy: { allowCookies: true, allowLocalUploads: false, uploadDirs: [] },
			log: (line) => logs.push(line),
		});
		allowed.bind(tabs);
		registries.push(allowed);
		allowed.hooks().attached?.(tabs.handle(id));
		const jar = await allowed.readStorage(id, { store: "cookies" });
		assert.ok(jar.value.some((c) => c.name === "smoke_sid" && c.httpOnly === true));
		await allowed.writeStorage(id, {
			store: "cookies",
			operation: "set",
			cookie: { name: "added", value: "yes", path: "/" },
		});
		const seen = await allowed.cdp(id, "Network.getCookies", { urls: [`${origin}/`] });
		assert.ok(seen.value.cookies.some((c) => c.name === "added" && c.value === "yes"));
		await allowed.writeStorage(id, { store: "cookies", operation: "delete", key: "added" });
		const after = await allowed.readStorage(id, { store: "cookies", key: "added" });
		assert.deepEqual(after.value, []);
	});

	await step("upload staged and inline base64 files", async function uploadStaged() {
		const staged = await controls.stage({
			name: "notes.txt",
			data: Buffer.from("first ").toString("base64"),
		});
		const more = await controls.stage({
			name: "notes.txt",
			fileId: staged.fileId,
			offset: staged.bytes,
			data: Buffer.from("second").toString("base64"),
		});
		assert.equal(more.bytes, 12);
		const result = await controls.upload(id, {
			selector: "#up",
			fileIds: [staged.fileId],
			files: [{ name: "inline.txt", data: Buffer.from("inline").toString("base64") }],
		});
		assert.equal(result.uploaded, 2);
		const names = await controls
			.control(id)
			.evaluate(
				"Promise.all([...document.querySelector('#up').files].map(async (f) => f.name + ':' + (await f.text())))",
			);
		assert.deepEqual(names.value, ["notes.txt:first second", "inline.txt:inline"]);
	});

	const uploads = join(home, "uploads");
	mkdirSync(uploads);
	writeFileSync(join(uploads, "inside.txt"), "inside");
	const outside = join(home, "outside.txt");
	writeFileSync(outside, "outside");
	symlinkSync(outside, join(uploads, "link.txt"));

	await step("host paths refused by default", async function pathRefused() {
		await refused(
			controls.upload(id, { selector: "#up", paths: [join(uploads, "inside.txt")] }),
			/--upload-dir/,
		);
	});

	await step("host paths inside --upload-dir", async function scoped() {
		const scoped = new PageControls({
			state: join(home, "scoped"),
			policy: { allowCookies: false, allowLocalUploads: false, uploadDirs: [uploads] },
			log: (line) => logs.push(line),
		});
		scoped.bind(tabs);
		registries.push(scoped);
		scoped.hooks().attached?.(tabs.handle(id));
		const result = await scoped.upload(id, {
			selector: "#up",
			paths: [join(uploads, "inside.txt")],
		});
		assert.equal(result.uploaded, 1);
		const names = await scoped
			.control(id)
			.evaluate("[...document.querySelector('#up').files].map((f) => f.name)");
		assert.deepEqual(names.value, ["inside.txt"]);
		await refused(scoped.upload(id, { selector: "#up", paths: [outside] }), /--upload-dir/);
		await refused(
			scoped.upload(id, { selector: "#up", paths: [join(uploads, "link.txt")] }),
			/--upload-dir/,
		);
		await refused(
			scoped.upload(id, { selector: "#up", paths: [`${uploads}/../outside.txt`] }),
			/--upload-dir/,
		);
	});

	await step("record a person's steps with the password masked", async function recordSteps() {
		const control = controls.control(id);
		const fresh = await control.snapshot({});
		const started = await controls.recording(id, {
			command: "record",
			operation: "start",
			name: "smoke",
		});
		assert.equal(started.active, true);
		await control.action({ action: "click", ref: refFor(fresh.snapshot, /textbox "Name"/) });
		await control.action({ action: "type", text: "Grace" });
		await control.action({
			action: "type",
			ref: refFor(fresh.snapshot, /textbox "Secret"/),
			text: TYPED,
		});
		await control.action({ action: "press", key: "Tab" });
		await sleep(400);
		await control.action({ action: "click", ref: refFor(fresh.snapshot, /button "Send"/) });
		await until("the POST", () =>
			controls
				.network(id, { text: "/api/data" })
				.entries.find((e) => e.method === "POST" && e.finished),
		);
		await sleep(1500);
		await controls.recording(id, { command: "record", operation: "mark", text: "sent the form" });
		const stopped = await controls.recording(id, { command: "record", operation: "stop" });
		const recordingId = stopped.saved.id;
		const read = await controls.recording(undefined, {
			command: "recording-read",
			recordingId,
			format: "json",
		});
		const steps = read.recording.steps;
		const secretFill = steps.find((s) => s.kind === "fill" && s.target?.type === "password");
		assert.ok(secretFill, `no password fill in ${JSON.stringify(steps)}`);
		assert.equal(secretFill.masked, true);
		assert.ok(
			steps.some((s) => s.kind === "fill" && /Grace$/.test(String(s.value))),
			JSON.stringify(steps),
		);
		assert.ok(steps.some((s) => s.kind === "mark" && s.text === "sent the form"));
		const outline = await controls.recording(undefined, { command: "recording-read", recordingId });
		assert.match(outline.outline, /sent the form/);
		// Nothing written for the recording holds the typed password or the body's token.
		const dir = join(home, "recordings", recordingId);
		function scan(folder) {
			for (const name of readdirSync(folder)) {
				const path = join(folder, name);
				if (statSync(path).isDirectory()) scan(path);
				else {
					const text = readFileSync(path, "latin1");
					assert.ok(!text.includes(TYPED), `${name} holds the typed password`);
					assert.ok(!text.includes(BODY_VALUE), `${name} holds the body's token`);
				}
			}
		}
		scan(dir);
		const list = await controls.recording(undefined, { command: "recordings" });
		assert.ok(list.recordings.some((r) => r.id === recordingId));
	});

	process.stdout.write(`smoke: ${results.length} checks passed\n`);
} catch (error) {
	failed = true;
	process.stderr.write(`smoke: FAILED: ${error instanceof Error ? error.stack : String(error)}\n`);
	if (logs.length) process.stderr.write(`log:\n${logs.slice(-30).join("\n")}\n`);
} finally {
	for (const r of registries) await r.dispose().catch(() => {});
	tabs?.dispose();
	if (chrome) {
		const closed = await closeChrome(chrome.cdp, profile, 10_000).catch(() => false);
		if (!closed) killChrome(profile);
	}
	server.close();
	rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
