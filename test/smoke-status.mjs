#!/usr/bin/env node
// Real end-to-end smoke test of the /status dashboard against a running daemon and a second headless Chrome that
// views it. No network beyond loopback. Uses the built package in dist/ (`npm run smoke` builds it first). Exits
// 77 when this machine has no Chrome for GlassTab to find (the gate reports a skip).
//
// It starts a daemon (`glasstab start --headless`, a temporary home, `--plugins-dir examples`) and a fixture site,
// then fills the dashboard with real data: a tab with console lines, a download, a saved log, a saved recording,
// a completed run of the example plugin, and a second profile. A viewer Chrome opens the signed-in link from
// `glasstab status --json` and checks that the 303 drops the token from the address, that the page makes no
// failed, external or console-erroring requests, that the theme switch moves between System, Light and Dark,
// that keyboard focus is visible, that Start and Stop recording work from the page, and that nothing overflows
// sideways at 1280x900 and 390x844. With GLASSTAB_CAPTURE_DIR set it writes status-{wide,narrow}-{light,dark}.png
// there for visual review.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = new URL("../dist/", import.meta.url);
const cli = fileURLToPath(new URL("cli.js", dist));
const examples = fileURLToPath(new URL("../examples/", import.meta.url));

async function load(path) {
	return import(new URL(path, dist).href);
}

const { ChromeRefused, closeChrome, findChrome, killChrome, startChrome } =
	await load("main/chrome.js");
const { CdpSession } = await load("main/cdp.js");
const { profileDir } = await load("main/profiles.js");
const { readServer, DAEMON_FLAG } = await load("main/serverFile.js");
const { rpcAnswer } = await load("automation/glasstab-browser.js");

const SKIP = 77;
const TOTAL_MS = 240_000;
const WIDE = { width: 1280, height: 900, mobile: false };
const NARROW = { width: 390, height: 844, mobile: true };

const PAGE = `<!doctype html>
<html><head><title>Status fixture</title><meta name="description" content="A page for the status smoke test."></head>
<body>
<h1>Status fixture</h1>
<h2>Orders</h2>
<a id="dl" href="/report.csv" download>Download report</a>
<script>console.log("fixture ready"); console.warn("fixture warning");</script>
</body></html>`;

function serve() {
	const server = createServer(function handle(req, res) {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(PAGE);
		} else if (url.pathname === "/report.csv") {
			res.writeHead(200, {
				"content-type": "text/csv",
				"content-disposition": 'attachment; filename="report.csv"',
			});
			res.end("id,total\n1,42\n");
		} else {
			res.writeHead(404);
			res.end();
		}
	});
	return new Promise(function listening(resolve) {
		server.listen(0, "127.0.0.1", function ready() {
			resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
		});
	});
}

function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

async function until(what, check, ms = 20_000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(150);
	}
}

function daemonsOn(home) {
	const ps = spawnSync("ps", ["-ax", "-ww", "-o", "pid=,args="], { encoding: "utf8" });
	return (ps.stdout ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.includes(home) && line.includes(DAEMON_FLAG))
		.map((line) => Number(line.split(/\s+/)[0]))
		.filter((pid) => pid !== process.pid);
}

const home = mkdtempSync(join(tmpdir(), "glasstab-smoke-status-"));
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

const captureDir = process.env.GLASSTAB_CAPTURE_DIR || "";
const env = { ...process.env, GLASSTAB_HOME: home };
for (const key of [
	"GLASSTAB_PORT",
	"GLASSTAB_ALLOW_COOKIES",
	"GLASSTAB_ALLOW_LOCAL_UPLOADS",
	"GLASSTAB_UPLOAD_DIRS",
	"GLASSTAB_CAPTURE_DIR",
])
	delete env[key];
const viewerProfile = join(home, "viewer-profile");
const { server, origin: fixture } = await serve();
let viewer = null;
let cleaned = false;

function runCli(args) {
	return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 120_000 });
}

async function cleanup() {
	if (cleaned) return;
	cleaned = true;
	if (viewer) await closeChrome(viewer.cdp, viewerProfile, 5000).catch(() => {});
	killChrome(viewerProfile);
	if (daemonsOn(home).length > 0) runCli(["stop", "--home", home, "--close-browser"]);
	for (const pid of daemonsOn(home)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	killChrome(profileDir(home));
	server.close();
	rmSync(home, { recursive: true, force: true });
}

const watchdog = setTimeout(() => {
	process.stderr.write(`smoke-status: timed out after ${TOTAL_MS / 1000} s\n`);
	cleanup().finally(() => process.exit(1));
}, TOTAL_MS);
watchdog.unref();

async function step(name, work) {
	const started = Date.now();
	await work();
	process.stdout.write(`  ok  ${name} (${Date.now() - started} ms)\n`);
}

let failed = false;
try {
	process.stdout.write(`smoke-status: ${found.source} Chrome, fixture on ${fixture}\n`);

	const started = runCli([
		"start",
		"--home",
		home,
		"--port",
		"0",
		"--headless",
		"--chrome",
		found.path,
		"--plugins-dir",
		examples,
	]);
	assert.equal(started.status, 0, `${started.stdout}${started.stderr}`);
	const record = readServer(home);
	assert.ok(record?.port, "server.json names the daemon's port");
	const base = `http://127.0.0.1:${record.port}`;
	const token = readFileSync(join(home, "token"), "utf8").trim();
	const auth = { authorization: `Bearer ${token}` };
	let rpcId = 0;

	async function callTool(name, args) {
		const res = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				...auth,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: ++rpcId,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		const answer = rpcAnswer(res.headers.get("content-type") ?? "", await res.text());
		assert.ok(answer.result && !answer.result.isError, `${name}: ${JSON.stringify(answer)}`);
		const text = answer.result.content?.find((c) => c.type === "text")?.text ?? "null";
		return JSON.parse(text);
	}

	async function api(method, path, body) {
		const res = await fetch(`${base}${path}`, {
			method,
			headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
		const data = await res.json();
		assert.ok(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
		return data;
	}

	let tabId = "";
	await step(
		"the dashboard's data is real: tab, logs, download, plugin run, recording, profile",
		async () => {
			const opened = await callTool("open_tab", { url: `${fixture}/` });
			tabId = opened.tabId ?? opened.tab?.id ?? opened.id;
			assert.ok(tabId, JSON.stringify(opened));
			await callTool("evaluate_browser", {
				tabId,
				expression: "document.getElementById('dl').click(); true",
			});
			const run = await callTool("run_page_action", {
				plugin: "hello-plugin",
				action: "collect_headings",
				tabId,
				waitSeconds: 30,
			});
			assert.equal(run.status ?? run.run?.status, "completed", JSON.stringify(run));
			const saved = await api("POST", `/api/status/tabs/${tabId}/save-log`, {});
			assert.equal(saved.result.saved, true);
			await api("POST", `/api/status/tabs/${tabId}/recording`, {
				operation: "start",
				name: "Fixture walk",
			});
			await api("POST", `/api/status/tabs/${tabId}/recording`, { operation: "stop" });
			await api("POST", "/api/status/profiles", { id: "work", label: "Work sign-ins" });
			const snapshot = await until("the download in the snapshot", async () => {
				const s = await api("GET", "/api/status");
				return s.downloads.length > 0 ? s : null;
			});
			assert.ok(snapshot.tabs.some((t) => t.id === tabId));
			assert.ok(snapshot.recordings.some((r) => r.name === "Fixture walk"));
			assert.ok(snapshot.runs.some((r) => r.status === "completed"));
			assert.ok(snapshot.logs.some((l) => l.tabId === tabId));
			assert.ok(snapshot.profiles.some((p) => p.id === "work"));
			assert.ok(snapshot.plugins.some((p) => p.id === "hello-plugin"));
			assert.match(String(snapshot.chrome.version ?? ""), /Chrome/);
		},
	);

	let link = "";
	await step("glasstab status prints the signed-in link", async () => {
		const status = runCli(["status", "--home", home, "--json"]);
		assert.equal(status.status, 0, status.stderr);
		link = JSON.parse(status.stdout).statusUrl;
		assert.match(link, new RegExp(`^${base}/status\\?token=[A-Za-z0-9_-]{20,}$`));
		assert.ok(!link.includes(token), "the link never carries the bearer token itself");
		const locked = await fetch(`${base}/status`);
		assert.equal(locked.status, 401);
		assert.match(await locked.text(), /glasstab status --open/);
	});

	// The viewer: a second headless Chrome on a profile of its own.
	viewer = await startChrome({
		chrome: found.path,
		profile: viewerProfile,
		headless: true,
		acceptedFrom: found.acceptedFrom,
		log: () => {},
	});
	const { targetId } = await viewer.cdp.send("Target.createTarget", { url: "about:blank" });
	const { sessionId } = await viewer.cdp.send("Target.attachToTarget", { targetId, flatten: true });
	const page = new CdpSession(viewer.cdp, sessionId);
	const problems = [];
	const requests = [];
	page.on(function event(method, params) {
		if (
			method === "Runtime.consoleAPICalled" &&
			(params.type === "error" || params.type === "assert")
		)
			problems.push(`console ${params.type}: ${JSON.stringify(params.args?.map((a) => a.value))}`);
		else if (method === "Runtime.exceptionThrown")
			problems.push(
				`uncaught: ${params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text}`,
			);
		else if (method === "Log.entryAdded" && params.entry?.level === "error")
			problems.push(`log: ${params.entry.text} ${params.entry.url ?? ""}`);
		else if (method === "Network.requestWillBeSent") requests.push(params.request.url);
		else if (method === "Network.loadingFailed")
			problems.push(`failed request: ${params.errorText} ${params.requestId}`);
		else if (method === "Network.responseReceived" && params.response.status >= 400)
			problems.push(`HTTP ${params.response.status}: ${params.response.url}`);
	});
	await Promise.all([
		page.send("Page.enable"),
		page.send("Runtime.enable"),
		page.send("Log.enable"),
		page.send("Network.enable"),
		page.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
	]);

	async function evaluate(expression) {
		const answer = await page.send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		if (answer.exceptionDetails)
			throw new Error(
				`evaluate: ${answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text}`,
			);
		return answer.result.value;
	}

	async function viewport(size, scheme) {
		await page.send("Emulation.setDeviceMetricsOverride", {
			width: size.width,
			height: size.height,
			deviceScaleFactor: 1,
			mobile: size.mobile,
		});
		await page.send("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-color-scheme", value: scheme }],
		});
		await sleep(250);
	}

	async function rendered() {
		await until("the dashboard's data", () =>
			evaluate(
				"document.getElementById('connection').dataset.state === 'accent' && document.querySelectorAll('#tabs tbody tr').length > 0",
			),
		);
	}

	await step("the link signs in and the 303 takes the token out of the address", async () => {
		await viewport(WIDE, "light");
		await page.send("Page.navigate", { url: link });
		await until("the dashboard to load", () =>
			evaluate("document.readyState === 'complete' && location.pathname === '/status'").catch(
				() => false,
			),
		);
		await rendered();
		assert.equal(await evaluate("location.href"), `${base}/status`);
		assert.equal(await evaluate("location.search"), "");
		assert.equal(await evaluate("document.cookie"), "", "the session cookie is HttpOnly");
		const sections = await evaluate(`({
			tabs: document.querySelectorAll('#tabs tbody tr').length,
			profiles: document.querySelectorAll('#profiles tbody tr').length,
			recordings: document.querySelectorAll('#recordings tbody tr').length,
			runs: document.querySelectorAll('#runs tbody tr').length,
			plugins: document.querySelectorAll('#plugins li').length,
			downloads: document.querySelectorAll('#downloads tbody tr').length,
			logs: document.querySelectorAll('#logs tbody tr').length,
			cookies: document.getElementById('cookie-policy').textContent,
			chrome: document.getElementById('chrome-version').textContent,
		})`);
		assert.ok(sections.tabs >= 1, JSON.stringify(sections));
		assert.ok(sections.profiles >= 2, JSON.stringify(sections));
		assert.ok(sections.recordings >= 1, JSON.stringify(sections));
		assert.ok(sections.runs >= 1, JSON.stringify(sections));
		assert.ok(sections.plugins >= 1, JSON.stringify(sections));
		assert.ok(sections.downloads >= 1, JSON.stringify(sections));
		assert.ok(sections.logs >= 1, JSON.stringify(sections));
		assert.equal(sections.cookies, "Blocked");
		assert.match(sections.chrome, /Chrome/);
	});

	await step("a saved log opens in the viewer", async () => {
		await evaluate(
			"[...document.querySelectorAll('#logs button')].find((b) => b.textContent === 'Console').click()",
		);
		await until("the log viewer", () =>
			evaluate(
				"document.getElementById('viewer').open && /fixture ready/.test(document.getElementById('viewer-body').textContent)",
			),
		);
		await evaluate("document.querySelector('#viewer [data-cse-dialog-close]').click()");
		await until("the viewer to close", () => evaluate("!document.getElementById('viewer').open"));
	});

	await step("the theme switch moves between System, Light and Dark and remembers it", async () => {
		const surface = "getComputedStyle(document.body).backgroundColor";
		await evaluate("document.querySelector('[data-cse-theme-value=dark]').click()");
		assert.equal(await evaluate("document.documentElement.dataset.theme"), "dark");
		assert.equal(await evaluate("localStorage.getItem('cse-theme')"), "dark");
		const dark = await evaluate(surface);
		await evaluate("document.querySelector('[data-cse-theme-value=light]').click()");
		assert.equal(await evaluate("document.documentElement.dataset.theme"), "light");
		const light = await evaluate(surface);
		assert.notEqual(dark, light);
		await evaluate("document.querySelector('[data-cse-theme-value=system]').click()");
		assert.equal(await evaluate("document.documentElement.getAttribute('data-theme')"), null);
		assert.equal(await evaluate("localStorage.getItem('cse-theme')"), null);
		assert.equal(await evaluate(surface), light, "System follows the light device preference");
		await viewport(WIDE, "dark");
		assert.equal(await evaluate(surface), dark, "System follows the dark device preference");
		assert.equal(
			await evaluate(
				"document.querySelector('[data-cse-theme-value=system]').getAttribute('aria-pressed')",
			),
			"true",
		);
		await viewport(WIDE, "light");
	});

	await step("keyboard focus is visible", async () => {
		// A fresh load, so sequential focus starts at the top of the page.
		await page.send("Page.reload");
		await until("the reload", () =>
			evaluate("document.readyState === 'complete'").catch(() => false),
		);
		await rendered();
		await page.send("Page.bringToFront");
		const seen = [];
		for (let i = 0; i < 6; i++) {
			await page.send("Input.dispatchKeyEvent", {
				type: "keyDown",
				key: "Tab",
				code: "Tab",
				windowsVirtualKeyCode: 9,
			});
			await page.send("Input.dispatchKeyEvent", {
				type: "keyUp",
				key: "Tab",
				code: "Tab",
				windowsVirtualKeyCode: 9,
			});
			seen.push(
				await evaluate(`(() => {
					const el = document.activeElement;
					const style = getComputedStyle(el);
					return { tag: el.tagName, text: (el.textContent || '').trim().slice(0, 30), outline: style.outlineStyle, width: style.outlineWidth, visible: el.matches(':focus-visible') };
				})()`),
			);
		}
		assert.equal(seen[0].text, "Skip to the dashboard", JSON.stringify(seen));
		for (const s of seen) {
			assert.ok(s.visible, JSON.stringify(s));
			assert.equal(s.outline, "solid", JSON.stringify(s));
			assert.equal(s.width, "2px", JSON.stringify(s));
		}
		assert.ok(
			seen.some((s) => s.text === "Refresh"),
			JSON.stringify(seen),
		);
		await evaluate("document.activeElement.blur()");
	});

	async function recordingNow() {
		const s = await api("GET", "/api/status");
		return s.tabs.find((t) => t.id === tabId)?.recording ?? null;
	}

	async function capture(name) {
		if (!captureDir) return;
		const metrics = await page.send("Page.getLayoutMetrics");
		const size = metrics.cssContentSize ?? metrics.contentSize;
		const shot = await page.send("Page.captureScreenshot", {
			format: "png",
			captureBeyondViewport: true,
			clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
		});
		writeFileSync(join(captureDir, name), Buffer.from(shot.data, "base64"));
		process.stdout.write(`      wrote ${join(captureDir, name)}\n`);
	}

	async function noOverflow(label) {
		const sizes = await evaluate(
			"({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth, body: document.body.scrollWidth })",
		);
		assert.ok(sizes.scroll <= sizes.inner, `${label}: ${JSON.stringify(sizes)}`);
		assert.ok(sizes.body <= sizes.inner, `${label}: ${JSON.stringify(sizes)}`);
	}

	await step("Start recording from the page shows the live indicator", async () => {
		await evaluate(`(() => {
			const select = document.getElementById('record-tab');
			select.value = ${JSON.stringify(tabId)};
			select.dispatchEvent(new Event('change'));
			document.getElementById('record-name').value = 'From the dashboard';
			document.getElementById('record-start').click();
		})()`);
		await until("the recording to start", async () => (await recordingNow())?.active === true);
		await until("the live indicator", () =>
			evaluate(
				"/^Recording/.test(document.getElementById('recording-state').textContent) && document.getElementById('recording-state').classList.contains('cse-tag-signal') && !document.getElementById('record-stop').disabled",
			),
		);
	});

	if (captureDir) mkdirSync(captureDir, { recursive: true });
	await step("no sideways overflow at 1280x900 and 390x844, in light and dark", async () => {
		for (const [size, label] of [
			[WIDE, "wide"],
			[NARROW, "narrow"],
		]) {
			for (const theme of ["light", "dark"]) {
				await viewport(size, theme);
				await evaluate("window.scrollTo(0, 0)");
				await rendered();
				await noOverflow(`${label} ${theme}`);
				await capture(`status-${label}-${theme}.png`);
			}
		}
		await viewport(WIDE, "light");
	});

	await step("Stop recording from the page saves it", async () => {
		await evaluate("document.getElementById('record-stop').click()");
		await until("the recording to stop", async () => (await recordingNow())?.active !== true);
		const s = await api("GET", "/api/status");
		assert.ok(s.recordings.some((r) => r.name === "From the dashboard" && r.endedAt));
		await until("the indicator to clear", () =>
			evaluate("document.getElementById('recording-state').textContent === 'Not recording'"),
		);
	});

	await step("no console errors, no failed and no external requests", async () => {
		await sleep(300);
		assert.deepEqual(problems, []);
		const outside = requests.filter(
			(url) => !url.startsWith(`${base}/`) && !url.startsWith("data:") && url !== link,
		);
		assert.deepEqual(outside, []);
		assert.ok(
			requests.some((url) => url.startsWith(`${base}/assets/cse-kit/fonts/`)),
			"fonts load locally",
		);
	});

	process.stdout.write("smoke-status: passed\n");
} catch (error) {
	failed = true;
	process.stderr.write(`smoke-status FAILED: ${error?.stack ?? error}\n`);
} finally {
	clearTimeout(watchdog);
	await cleanup();
}
process.exit(failed ? 1 : 0);
