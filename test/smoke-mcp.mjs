#!/usr/bin/env node
// Real end-to-end smoke test of the MCP daemon, the stdio bridge and the CLI against headless Chrome and a local
// fixture site on 127.0.0.1. No network beyond loopback. Uses the built package in dist/ (`npm run smoke` builds
// it first). Exits 77 when this machine has no Chrome for GlassTab to find (the gate reports a skip).
//
// It starts TWO `glasstab mcp` bridges at once on a cold home and checks that the startup lock lets exactly one
// daemon start, that both bridges initialize, list the tools and call them (tabs, navigation, snapshots, storage
// with cookies refused by default, the example plugin's action, its run and its item), that the automation
// helper drives the same daemon, that `glasstab upload` stages a local file into a page's file input, and that
// `glasstab stop --close-browser` leaves no daemon and no Chrome behind.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { ChromeRefused, findChrome, killChrome } = await load("main/chrome.js");
const { profileDir } = await load("main/profiles.js");
const { readServer, DAEMON_FLAG } = await load("main/serverFile.js");
const { connectGlassTab } = await load("automation/glasstab-browser.js");

const SKIP = 77;
const TOTAL_MS = 240_000;

const PAGE = `<!doctype html>
<html><head><title>MCP fixture</title><meta name="description" content="A page for the MCP smoke test."></head>
<body>
<h1>MCP fixture</h1>
<h2>Tools</h2>
<button id="count" onclick="window.clicks = (window.clicks || 0) + 1">Count</button>
<input id="up" type="file" aria-label="Files">
</body></html>`;

function serve() {
	const server = createServer(function handle(req, res) {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/") {
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"set-cookie": "smoke_sid=abc123; Path=/; HttpOnly",
			});
			res.end(PAGE);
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

/** Processes whose command line names this home: the daemon, and Chrome on its profiles. */
function processesOn(home) {
	const ps = spawnSync("ps", ["-ax", "-ww", "-o", "pid=,args="], { encoding: "utf8" });
	return (ps.stdout ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.includes(home))
		.map((line) => {
			const [pid, ...rest] = line.split(/\s+/);
			return { pid: Number(pid), args: rest.join(" ") };
		})
		.filter((p) => p.pid !== process.pid);
}

function daemonsOn(home) {
	return processesOn(home).filter((p) => p.args.includes(DAEMON_FLAG));
}

/** A stdio MCP client over a `glasstab mcp` child. */
function bridge(name, args, env) {
	const child = spawn(process.execPath, [cli, "mcp", ...args], {
		stdio: ["pipe", "pipe", "pipe"],
		env,
	});
	let buffer = "";
	let stderr = "";
	let id = 0;
	const waiting = new Map();
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", function data(chunk) {
		buffer += chunk;
		for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
			const line = buffer.slice(0, at).trim();
			buffer = buffer.slice(at + 1);
			if (!line) continue;
			const message = JSON.parse(line);
			const done = waiting.get(message.id);
			if (done) {
				waiting.delete(message.id);
				done(message);
			}
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", function data(chunk) {
		stderr += chunk;
	});
	function request(method, params, timeoutMs = 60_000) {
		const n = ++id;
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
		return new Promise(function answer(resolve, reject) {
			const timer = setTimeout(
				() => reject(new Error(`${name}: ${method} timed out\n${stderr}`)),
				timeoutMs,
			);
			waiting.set(n, function got(message) {
				clearTimeout(timer);
				resolve(message);
			});
		});
	}
	function notify(method, params = {}) {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	}
	async function call(tool, args = {}) {
		const message = await request("tools/call", { name: tool, arguments: args });
		assert.ok(message.result, `${name} ${tool}: ${JSON.stringify(message.error)}`);
		const text = message.result.content.find((c) => c.type === "text")?.text ?? "null";
		if (message.result.isError) {
			const error = new Error(`${tool}: ${text}`);
			error.toolError = text;
			throw error;
		}
		return { value: JSON.parse(text), content: message.result.content };
	}
	const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
	return {
		name,
		child,
		request,
		notify,
		call,
		exited,
		stderr: () => stderr,
		close() {
			child.stdin.end();
		},
	};
}

function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

async function until(what, check, ms = 15_000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(150);
	}
}

const home = mkdtempSync(join(tmpdir(), "glasstab-smoke-mcp-"));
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

const watchdog = setTimeout(() => {
	process.stderr.write(`smoke-mcp: timed out after ${TOTAL_MS / 1000} s\n`);
	cleanup().finally(() => process.exit(1));
}, TOTAL_MS);
watchdog.unref();

const { server, origin } = await serve();
const env = { ...process.env, GLASSTAB_HOME: home };
delete env.GLASSTAB_PORT;
delete env.GLASSTAB_ALLOW_COOKIES;
delete env.GLASSTAB_ALLOW_LOCAL_UPLOADS;
delete env.GLASSTAB_UPLOAD_DIRS;
const daemonFlags = [
	"--home",
	home,
	"--port",
	"0",
	"--headless",
	"--chrome",
	found.path,
	"--plugins-dir",
	examples,
];
const clients = [];
const results = [];
let failed = false;

async function step(name, work) {
	const started = Date.now();
	await work();
	results.push(name);
	process.stdout.write(`  ok  ${name} (${Date.now() - started} ms)\n`);
}

function runCli(args) {
	return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 120_000 });
}

let cleaned = false;
async function cleanup() {
	if (cleaned) return;
	cleaned = true;
	for (const client of clients) {
		client.close();
		await Promise.race([client.exited, sleep(3000)]);
		if (client.child.exitCode === null) client.child.kill("SIGKILL");
	}
	// Whatever is left on the home: stopped, then killed.
	if (daemonsOn(home).length > 0) runCli(["stop", "--home", home, "--close-browser"]);
	for (const p of daemonsOn(home)) {
		try {
			process.kill(p.pid, "SIGKILL");
		} catch {}
	}
	killChrome(profileDir(home));
	server.close();
	rmSync(home, { recursive: true, force: true });
}

try {
	process.stdout.write(`smoke-mcp: ${found.source} Chrome, fixture on ${origin}\n`);
	const a = bridge("A", daemonFlags, env);
	const b = bridge("B", daemonFlags, env);
	clients.push(a, b);

	await step("two bridges on a cold home start exactly one daemon", async function start() {
		const init = {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "smoke", version: "1" },
		};
		const [ia, ib] = await Promise.all([
			a.request("initialize", init, 120_000),
			b.request("initialize", init, 120_000),
		]);
		for (const answer of [ia, ib]) {
			assert.ok(answer.result, JSON.stringify(answer));
			assert.equal(answer.result.serverInfo.name, "glasstab");
		}
		a.notify("notifications/initialized");
		b.notify("notifications/initialized");
		const record = readServer(home);
		assert.ok(record, "server.json is written");
		const daemons = daemonsOn(home);
		assert.equal(daemons.length, 1, `daemons: ${JSON.stringify(daemons)}`);
		assert.equal(daemons[0].pid, record.pid);
		const health = await fetch(`http://127.0.0.1:${record.port}/health`).then((r) => r.json());
		assert.equal(health.pid, record.pid);
		assert.equal(health.ok, true);
		assert.ok(!JSON.stringify(health).includes(readFileSync(join(home, "token"), "utf8").trim()));
	});

	await step("both bridges list the tools", async function list() {
		const [la, lb] = await Promise.all([a.request("tools/list", {}), b.request("tools/list", {})]);
		const names = la.result.tools.map((t) => t.name);
		assert.deepEqual(
			lb.result.tools.map((t) => t.name),
			names,
		);
		for (const name of [
			"list_tabs",
			"open_tab",
			"read_browser_storage",
			"write_browser_storage",
			"run_page_action",
			"wait_page_run",
			"upload_browser_files",
			"record_browser_actions",
		])
			assert.ok(names.includes(name), `missing ${name}`);
		for (const name of ["prompt_chatgpt", "inspector_link", "close_dispatch"])
			assert.ok(!names.includes(name), `has ${name}`);
	});

	let tabId = "";
	await step("A opens a tab, navigates and snapshots", async function browse() {
		const opened = await a.call("open_tab", { url: "about:blank" });
		tabId = opened.value.tab.id;
		await until("the tab's control", async () => {
			try {
				await a.call("get_browser_state", { tabId });
				return true;
			} catch {
				return false;
			}
		});
		const nav = await a.call("navigate_browser", {
			tabId,
			to: "url",
			url: `${origin}/`,
			waitFor: { text: "MCP fixture", timeoutMs: 10_000 },
		});
		assert.equal(nav.value.outcome, "done");
		const snap = await a.call("read_browser_snapshot", { tabId });
		assert.match(snap.value.snapshot, /heading "MCP fixture"/);
		assert.match(snap.value.snapshot, /button "Count" \[ref=/);
	});

	await step("B sees the tab and uses its storage; cookies are refused", async function storage() {
		const listed = await b.call("list_tabs", {});
		assert.ok(listed.value.tabs.some((t) => t.id === tabId));
		await b.call("write_browser_storage", {
			tabId,
			store: "local",
			operation: "set",
			key: "smoke",
			value: "from-b",
		});
		const read = await a.call("read_browser_storage", { tabId, store: "local", key: "smoke" });
		assert.deepEqual(read.value.value, { key: "smoke", value: "from-b" });
		await assert.rejects(
			b.call("read_browser_storage", { tabId, store: "cookies" }),
			/refused: .*--allow-cookies/,
		);
		await assert.rejects(
			b.call("browser_cdp", { tabId, method: "Network.getCookies", params: {} }),
			/refused/,
		);
	});

	await step("B runs the example plugin's action and reads its item", async function plugin() {
		const actions = await b.call("list_page_actions", {});
		assert.ok(
			actions.value.actions.some(
				(x) => x.plugin === "hello-plugin" && x.action === "collect_headings",
			),
		);
		const started = await b.call("run_page_action", {
			plugin: "hello-plugin",
			action: "collect_headings",
			input: {},
			tabId,
		});
		const runId = started.value.run.id;
		assert.match(runId, /^r/);
		const waited = await a.call("wait_page_run", { runId, timeoutMs: 30_000 });
		assert.equal(waited.value.run.status, "completed", waited.value.run.reason);
		assert.equal(waited.value.run.result.title, "MCP fixture");
		const [itemId] = waited.value.run.items;
		const item = await b.call("read_item", { id: itemId });
		assert.equal(item.value.item.title, "MCP fixture");
		assert.deepEqual(
			item.value.files.map((f) => f.path),
			["summary.md", "page.json"],
		);
		assert.match(readFileSync(item.value.files[0].absolutePath, "utf8"), /^# MCP fixture/);
	});

	await step("the automation helper drives the same daemon", async function automation() {
		const browser = await connectGlassTab({ tab: tabId, env, log: null });
		await browser.click({ role: "button", name: "Count" });
		assert.equal(await browser.evaluate("window.clicks"), 1);
		const run = await browser.runAction("hello-plugin", "collect_headings", {}, 30_000);
		assert.equal(run.status, "completed");
	});

	await step("glasstab upload stages a local file into the page", async function upload() {
		const file = join(home, "smoke-upload.txt");
		writeFileSync(file, "uploaded by the smoke test\n");
		const staged = runCli(["upload", file, "--home", home, "--json"]);
		assert.equal(staged.status, 0, staged.stderr);
		const only = JSON.parse(staged.stdout);
		assert.equal(only.staged[0].name, "smoke-upload.txt");
		assert.match(only.staged[0].fileId, /^s/);
		const done = runCli(["upload", file, "--home", home, "--tab", tabId, "--selector", "#up"]);
		assert.equal(done.status, 0, done.stderr);
		const out = JSON.parse(done.stdout);
		assert.equal(out.uploaded.uploaded, 1);
		const names = await a.call("evaluate_browser", {
			tabId,
			expression: "[...document.querySelector('#up').files].map((f) => f.name + ':' + f.size)",
		});
		assert.deepEqual(names.value.value, ["smoke-upload.txt:27"]);
		const refused = await a
			.call("upload_browser_files", {
				tabId,
				selector: "#up",
				paths: [file],
			})
			.then(
				() => null,
				(error) => error.toolError,
			);
		assert.match(String(refused), /refused: .*--allow-local-uploads/);
	});

	await step("glasstab status reports the daemon", async function status() {
		const said = runCli(["status", "--home", home, "--json"]);
		assert.equal(said.status, 0, said.stderr);
		const data = JSON.parse(said.stdout);
		assert.equal(data.running, true);
		assert.equal(data.pid, readServer(home).pid);
		assert.deepEqual(
			data.plugins.map((p) => p.id),
			["hello-plugin"],
		);
		assert.equal(data.policy.allowCookies, false);
	});

	await step("stop --close-browser leaves no daemon and no Chrome", async function stop() {
		for (const client of clients) client.close();
		const codes = await Promise.all(clients.map((c) => c.exited));
		assert.deepEqual(codes, [0, 0]);
		const stopped = runCli(["stop", "--home", home, "--close-browser"]);
		assert.equal(stopped.status, 0, stopped.stderr);
		await until("every process on the home to go", () => processesOn(home).length === 0, 20_000);
		assert.equal(readServer(home), null);
	});

	process.stdout.write(`smoke-mcp: ${results.length} checks passed\n`);
} catch (error) {
	failed = true;
	process.stderr.write(
		`smoke-mcp: FAILED: ${error instanceof Error ? error.stack : String(error)}\n`,
	);
	for (const client of clients) {
		const said = client.stderr().trim();
		if (said)
			process.stderr.write(`bridge ${client.name}:\n${said.split("\n").slice(-20).join("\n")}\n`);
	}
	try {
		const log = readFileSync(join(home, "logs", "daemon.log"), "utf8");
		process.stderr.write(`daemon log:\n${log.trimEnd().split("\n").slice(-30).join("\n")}\n`);
	} catch {}
} finally {
	await cleanup();
}
process.exit(failed ? 1 : 0);
