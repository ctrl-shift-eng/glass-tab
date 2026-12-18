// glasstab-browser: drive a GlassTab tab from a Node.js script, for automations written from a recording
// (read_browser_recording). One file with no dependencies beyond Node.js 22: copy it next to your script, or
// import it from the package as `glasstab/automation`.
//
//   import { connectGlassTab } from "glasstab/automation";
//   const browser = await connectGlassTab({ tab: process.argv[2] });
//   await browser.click({ role: "button", name: "Search" });
//   await browser.waitFor({ text: "Results", timeoutMs: 60_000 });
//
// It talks to the running GlassTab daemon's MCP endpoint on 127.0.0.1 with its bearer token, and acts with real
// input in the tab, in the browser window, signed in as its profile is.
//
// The address is GLASSTAB_MCP_URL, else the daemon's port from `<home>/server.json`. The token is GLASSTAB_TOKEN,
// else `<home>/token`. The home folder is GLASSTAB_HOME, else `~/.glasstab`. The token is read, never printed.
//
// Elements are found the way a recording describes them: role and name first, then label, text, test id or a CSS
// selector. Each step prints one line; a step that cannot go on throws with what the page showed.

import { appendFile, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";

/** One piece of a file sent to the daemon (stage_browser_file): 4 MiB. */
const PIECE = 4 * 1024 * 1024;
/** One read of a downloaded file (read_browser_file): 1 MiB. */
const READ = 1024 * 1024;

/** How to find an element. Role and name are what a snapshot outline shows: `button "Search"`. */
export interface Locator {
	role?: string;
	/** The accessible name. A string matches exactly (case and spaces aside), unless `exact: false`. */
	name?: string | RegExp;
	exact?: boolean;
	/** The nth match, from 0, when more than one fits. */
	nth?: number;
	/** A field's label, text inside the element, its data-testid, or a selector: found in the page. */
	label?: string;
	text?: string;
	testId?: string;
	css?: string;
	/** A ref from a snapshot taken just now. */
	ref?: string;
}

export interface WaitFor {
	/** Text that appears in the page, or goes. */
	text?: string;
	textGone?: string;
	/** A substring of the page's address. */
	url?: string;
	/** An element that appears. */
	locator?: Locator;
	/** A request whose address contains this (or matches) finishes after the wait began; `status`: with it. */
	response?: string | RegExp;
	status?: number;
	/** Default 30 s. Long waits are fine: the wait polls. */
	timeoutMs?: number;
}

export class GlassTabError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GlassTabError";
	}
}

type Result = Record<string, unknown>;
type Env = Record<string, string | undefined>;
interface Content {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
}
interface NetworkEntry {
	id: string;
	url: string;
	status?: number;
	finished: boolean;
	failed?: boolean;
}
interface OutlineElement {
	role: string;
	name: string;
	ref: string;
	line: string;
}
interface RpcAnswer {
	error?: { message?: string };
	result?: { isError?: boolean; content?: Array<Content> };
}

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

function clean(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The lines of a snapshot outline that name an element: role, name and ref. */
export function outlineElements(outline: string): Array<OutlineElement> {
	const out: Array<OutlineElement> = [];
	for (const line of outline.split("\n")) {
		const m = line.match(/^\s*- ([A-Za-z]+)(?: ("(?:[^"\\]|\\.)*"))?.*\[ref=([^\]]+)\]\s*$/);
		if (!m) continue;
		let name = "";
		try {
			name = m[2] ? (JSON.parse(m[2]) as string) : "";
		} catch {
			name = "";
		}
		out.push({ role: m[1] as string, name, ref: m[3] as string, line: line.trim() });
	}
	return out;
}

/** The elements of an outline a locator's role and name fit. */
export function matchOutline(outline: string, l: Locator): Array<OutlineElement> {
	return outlineElements(outline).filter(function fits(e) {
		if (l.role && e.role.toLowerCase() !== l.role.toLowerCase()) return false;
		if (l.name === undefined) return Boolean(l.role);
		if (l.name instanceof RegExp) return l.name.test(e.name);
		return l.exact === false
			? clean(e.name).includes(clean(l.name))
			: clean(e.name) === clean(l.name);
	});
}

/** A locator in words, for the log and errors. */
export function describeLocator(l: Locator): string {
	if (l.ref) return l.ref;
	if (l.role || l.name !== undefined) {
		const name =
			l.name === undefined
				? ""
				: ` ${l.name instanceof RegExp ? String(l.name) : JSON.stringify(l.name)}`;
		return `${l.role ?? "element"}${name}`;
	}
	if (l.label) return `field labelled ${JSON.stringify(l.label)}`;
	if (l.testId) return `[data-testid=${JSON.stringify(l.testId)}]`;
	if (l.text) return `text ${JSON.stringify(l.text)}`;
	return l.css ?? "element";
}

/** The GlassTab home folder: GLASSTAB_HOME, else `~/.glasstab`. */
export function glassTabHome(env: Env = process.env): string {
	const override = env.GLASSTAB_HOME?.trim();
	return override ? resolve(override) : join(homedir(), ".glasstab");
}

/** The daemon's MCP address: GLASSTAB_MCP_URL, else from `<home>/server.json`. Empty when there is none. */
export async function defaultUrl(env: Env = process.env): Promise<string> {
	const given = env.GLASSTAB_MCP_URL?.trim();
	if (given) return given;
	const text = await readFile(join(glassTabHome(env), "server.json"), "utf8").catch(() => "");
	try {
		const port = (JSON.parse(text) as { port?: unknown }).port;
		return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
			? `http://127.0.0.1:${port}/mcp`
			: "";
	} catch {
		return "";
	}
}

/** The daemon's token: GLASSTAB_TOKEN, else `<home>/token`. Empty when there is none. */
export async function defaultToken(env: Env = process.env): Promise<string> {
	const given = env.GLASSTAB_TOKEN?.trim();
	if (given) return given;
	return (await readFile(join(glassTabHome(env), "token"), "utf8").catch(() => "")).trim();
}

export interface ConnectOptions {
	/** The tab's id, from list_tabs or open_tab. */
	tab: string;
	/** The MCP endpoint. Default: GLASSTAB_MCP_URL, else the running daemon's. */
	url?: string;
	/** The bearer token. Default: GLASSTAB_TOKEN, else the daemon's token file. */
	token?: string;
	/** Where each step's line goes. Default: the terminal. Null: nowhere. */
	log?: ((line: string) => void) | null;
	/** Where the defaults are read from. Default: `process.env`. */
	env?: Env;
}

/** Connects to a tab of the running GlassTab daemon, and checks the tab answers. */
export async function connectGlassTab(options: ConnectOptions): Promise<GlassTabBrowser> {
	const env = options.env ?? process.env;
	const url = options.url ?? (await defaultUrl(env));
	const token = options.token ?? (await defaultToken(env));
	if (!url)
		throw new GlassTabError(
			"GlassTab is not running: start it with `glasstab start`, or set GLASSTAB_MCP_URL",
		);
	if (!token)
		throw new GlassTabError(
			"no GlassTab token: run where GlassTab keeps its home folder, set GLASSTAB_TOKEN, or pass token",
		);
	const browser = new GlassTabBrowser(
		url,
		token,
		options.tab,
		options.log === undefined ? console.log : options.log,
	);
	const state = await browser.call("get_browser_state");
	if (!state.state) throw new GlassTabError(`the tab ${options.tab} did not answer`);
	return browser;
}

/** The JSON-RPC answer in a response: a JSON body, or the first message of an event stream. */
export function rpcAnswer(contentType: string, body: string): RpcAnswer {
	if (contentType.includes("text/event-stream")) {
		for (const event of body.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data) continue;
			const message = JSON.parse(data) as RpcAnswer & { id?: unknown };
			if ("result" in message || "error" in message) return message;
		}
		throw new GlassTabError("the event stream held no answer");
	}
	return JSON.parse(body) as RpcAnswer;
}

export class GlassTabBrowser {
	private n = 0;
	private id = 0;

	constructor(
		private readonly url: string,
		private readonly token: string,
		readonly tab: string,
		private readonly log: ((line: string) => void) | null,
	) {}

	/** Any GlassTab MCP tool, for this tab. Throws with the tool's own words when it refuses. */
	async call(tool: string, args: Result = {}): Promise<Result> {
		const content = await this.rpc(tool, args);
		const text = content.find((c) => c.type === "text")?.text ?? "null";
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			value = text;
		}
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Result)
			: { value };
	}

	/** One MCP tool call, a POST of its own. */
	private async rpc(tool: string, args: Result): Promise<Array<Content>> {
		let res: Response;
		try {
			res = await fetch(this.url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${this.token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: ++this.id,
					method: "tools/call",
					params: { name: tool, arguments: { tabId: this.tab, ...args } },
				}),
			});
		} catch (error) {
			throw new GlassTabError(`GlassTab did not answer at ${this.url}: ${errorText(error)}`);
		}
		if (res.status === 401) throw new GlassTabError("GlassTab refused the token");
		const body = await res.text();
		let answer: RpcAnswer;
		try {
			answer = rpcAnswer(res.headers.get("content-type") ?? "", body);
		} catch (error) {
			throw new GlassTabError(`${tool}: HTTP ${res.status}: ${errorText(error)}`);
		}
		if (answer.error) throw new GlassTabError(`${tool}: ${answer.error.message ?? "failed"}`);
		if (!answer.result || answer.result.isError)
			throw new GlassTabError(`${tool}: ${answer.result?.content?.[0]?.text ?? "no result"}`);
		return answer.result.content ?? [];
	}

	private say(what: string): void {
		this.n++;
		this.log?.(`${String(this.n).padStart(3)}  ${what}`);
	}

	/** A named stretch of the script, for the log. */
	async step<T>(name: string, work: () => Promise<T>): Promise<T> {
		this.log?.(`-- ${name}`);
		return work();
	}

	/** The page's accessibility outline, with a ref per element. */
	async snapshot(maxLength = 60_000): Promise<string> {
		return String((await this.call("read_browser_snapshot", { maxLength })).snapshot ?? "");
	}

	// Finding elements -------------------------------------------------------------------------------------------

	/** The element's ref or point, waiting for it to appear. Role and name come from the outline; the rest from the page. */
	async find(l: Locator, timeoutMs = 10_000): Promise<{ ref?: string; x?: number; y?: number }> {
		if (l.ref) return { ref: l.ref };
		const end = Date.now() + timeoutMs;
		let last = "";
		for (;;) {
			if (l.role || l.name !== undefined) {
				last = await this.snapshot();
				const hit = matchOutline(last, l)[l.nth ?? 0];
				if (hit) return { ref: hit.ref };
			} else {
				const at = await this.pagePoint(l);
				if (at) return at;
			}
			if (Date.now() >= end)
				throw new GlassTabError(
					`could not find ${describeLocator(l)} within ${timeoutMs / 1000}s.${last ? `\nThe page now:\n${last.slice(0, 4000)}` : ""}`,
				);
			await sleep(300);
		}
	}

	/** An element found by label, text, test id or selector: scrolled into view, its middle in CSS pixels. */
	private async pagePoint(l: Locator): Promise<{ x: number; y: number } | null> {
		const wanted = JSON.stringify({
			label: l.label,
			text: l.text,
			testId: l.testId,
			css: l.css,
			nth: l.nth ?? 0,
		});
		const r = await this.call("evaluate_browser", {
			expression: `(() => {
const l = ${wanted};
const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
let all = [];
if (l.css) all = [...document.querySelectorAll(l.css)];
else if (l.testId) all = [...document.querySelectorAll('[data-testid="' + CSS.escape(l.testId) + '"],[data-test="' + CSS.escape(l.testId) + '"],[data-qa="' + CSS.escape(l.testId) + '"]')];
else if (l.label) all = [...document.querySelectorAll('input,select,textarea')].filter((e) => [...(e.labels || [])].some((x) => norm(x.innerText) === norm(l.label)) || norm(e.getAttribute('aria-label')) === norm(l.label) || norm(e.placeholder) === norm(l.label));
else if (l.text) all = [...document.querySelectorAll('body *')].filter((e) => norm(e.innerText) === norm(l.text) && ![...e.children].some((c) => norm(c.innerText) === norm(l.text)));
const e = all[l.nth]; if (!e) return null;
e.scrollIntoView({ block: 'center', inline: 'center' });
const r = e.getBoundingClientRect(); if (!r.width && !r.height) return null;
return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`,
		});
		const v = r.value as { x: number; y: number } | null | undefined;
		return v ? { x: Math.max(0, v.x), y: Math.max(0, v.y) } : null;
	}

	private async act(
		action: string,
		l: Locator | undefined,
		extra: Result,
		line: string,
	): Promise<Result> {
		const at = l ? await this.find(l) : {};
		const r = await this.call("browser_action", { action, ...at, ...extra });
		const warnings = Array.isArray(r.warnings) ? r.warnings.map(String) : [];
		this.say(`${line}${warnings.length ? `  (${warnings.join("; ")})` : ""}`);
		if (r.dialog) this.say(`  a dialog is open: ${JSON.stringify(r.dialog)}`);
		return r;
	}

	// Acting -------------------------------------------------------------------------------------------------------

	async goto(url: string): Promise<void> {
		await this.call("navigate_browser", {
			to: "url",
			url,
			waitFor: { load: true, timeoutMs: 30_000 },
		});
		this.say(`goto ${url}`);
	}

	async reload(): Promise<void> {
		await this.call("navigate_browser", {
			to: "reload",
			waitFor: { load: true, timeoutMs: 30_000 },
		});
		this.say("reload");
	}

	async back(): Promise<void> {
		await this.call("navigate_browser", { to: "back", waitFor: { load: true } });
		this.say("back");
	}

	click(l: Locator): Promise<Result> {
		return this.act("click", l, {}, `click ${describeLocator(l)}`);
	}

	dblclick(l: Locator): Promise<Result> {
		return this.act("dblclick", l, {}, `dblclick ${describeLocator(l)}`);
	}

	rightclick(l: Locator): Promise<Result> {
		return this.act("rightclick", l, {}, `rightclick ${describeLocator(l)}`);
	}

	hover(l: Locator): Promise<Result> {
		return this.act("hover", l, {}, `hover ${describeLocator(l)}`);
	}

	/** Replaces a field's text. A field found by label, text or selector is clicked, cleared and typed into. */
	async fill(l: Locator, text: string): Promise<void> {
		const at = await this.find(l);
		if (at.ref) {
			await this.call("browser_action", { action: "fill", ref: at.ref, text });
		} else {
			await this.call("browser_action", { action: "click", ...at });
			await this.call("browser_action", {
				action: "press",
				key: process.platform === "darwin" ? "Meta+A" : "Control+A",
			});
			await this.call("browser_action", { action: "type", text });
		}
		// What is typed stays out of the log: it may be a password.
		this.say(`fill ${describeLocator(l)} (${text.length} characters)`);
	}

	/** Keys into the focused element, or the element first. What is typed stays out of the log. */
	type(text: string, l?: Locator): Promise<Result> {
		const where = l ? ` in ${describeLocator(l)}` : "";
		return this.keys("type", l, { text }, `type ${text.length} characters${where}`);
	}

	/** A key such as Enter, Escape, Tab, Meta+K. */
	press(key: string, l?: Locator): Promise<Result> {
		const where = l ? ` in ${describeLocator(l)}` : "";
		return this.keys("press", l, { key }, `press ${key}${where}`);
	}

	/** Keys go to the focused element: a ref is focused by the action; a point is clicked first. */
	private async keys(
		action: string,
		l: Locator | undefined,
		extra: Result,
		line: string,
	): Promise<Result> {
		const at = l ? await this.find(l) : {};
		if (at.ref) return this.act(action, { ref: at.ref }, extra, line);
		if (at.x !== undefined) await this.call("browser_action", { action: "click", ...at });
		return this.act(action, undefined, extra, line);
	}

	select(l: Locator, values: string | Array<string>): Promise<Result> {
		const v = Array.isArray(values) ? values : [values];
		return this.act("select", l, { values: v }, `select ${describeLocator(l)} = ${v.join(", ")}`);
	}

	check(l: Locator): Promise<Result> {
		return this.act("check", l, {}, `check ${describeLocator(l)}`);
	}

	uncheck(l: Locator): Promise<Result> {
		return this.act("uncheck", l, {}, `uncheck ${describeLocator(l)}`);
	}

	scroll(deltaY: number, l?: Locator): Promise<Result> {
		const where = l ? ` at ${describeLocator(l)}` : "";
		return this.act("scroll", l, { deltaY }, `scroll ${deltaY}${where}`);
	}

	/**
	 * Puts files from this machine in a file input: staged to the daemon in pieces (stage_browser_file), then given
	 * to the input. The locator is a ref, a role and name from the outline, or `{ css, nth? }` for a file input.
	 */
	async upload(l: Locator, paths: Array<string>): Promise<void> {
		const fileIds: Array<string> = [];
		for (const path of paths) {
			const bytes = await readFile(path);
			const name = basename(path);
			let fileId: string | undefined;
			for (let offset = 0; offset < bytes.length || offset === 0; offset += PIECE) {
				const r = await this.call("stage_browser_file", {
					name,
					data: bytes.subarray(offset, offset + PIECE).toString("base64"),
					...(fileId ? { fileId, offset } : {}),
				});
				fileId = String(r.fileId);
				if (bytes.length === 0) break;
			}
			if (fileId) fileIds.push(fileId);
		}
		const r = await this.call("upload_browser_files", { ...(await this.uploadTarget(l)), fileIds });
		const warnings = Array.isArray(r.warnings) ? r.warnings.map(String) : [];
		const names = paths.map((p) => basename(p)).join(", ");
		this.say(
			`upload ${names} to ${describeLocator(l)}${warnings.length ? `  (${warnings.join("; ")})` : ""}`,
		);
	}

	private async uploadTarget(l: Locator): Promise<Result> {
		if (l.css && !l.ref && !l.role && l.name === undefined)
			return l.nth === undefined ? { selector: l.css } : { selector: l.css, nth: l.nth };
		const at = await this.find(l);
		if (!at.ref)
			throw new GlassTabError(
				`${describeLocator(l)} is not in the page outline; use its role and name, its ref, or { css } for a file input`,
			);
		return { ref: at.ref };
	}

	// Waiting ------------------------------------------------------------------------------------------------------

	private async requests(): Promise<Array<NetworkEntry>> {
		const r = await this.call("read_browser_network", { limit: 200 });
		return Array.isArray(r.entries) ? (r.entries as Array<NetworkEntry>) : [];
	}

	/** Until every given condition holds. Polls, so any length is fine. */
	async waitFor(w: WaitFor): Promise<void> {
		const timeout = w.timeoutMs ?? 30_000;
		const start = Date.now();
		const seen = w.response ? new Set((await this.requests()).map((e) => e.id)) : null;
		function matches(url: string): boolean {
			return w.response instanceof RegExp ? w.response.test(url) : url.includes(String(w.response));
		}
		for (;;) {
			const unmet: Array<string> = [];
			if (w.text !== undefined || w.textGone !== undefined || w.url !== undefined) {
				const r = await this.call("evaluate_browser", {
					expression:
						"({ text: document.body ? document.body.innerText : '', url: location.href })",
				});
				const v = (r.value ?? { text: "", url: "" }) as { text: string; url: string };
				if (w.text !== undefined && !v.text.includes(w.text))
					unmet.push(`text ${JSON.stringify(w.text)}`);
				if (w.textGone !== undefined && v.text.includes(w.textGone))
					unmet.push(`text ${JSON.stringify(w.textGone)} to go`);
				if (w.url !== undefined && !v.url.includes(w.url)) unmet.push(`url ${w.url}`);
			}
			if (w.locator) {
				const found = await this.find(w.locator, 0).then(
					() => true,
					() => false,
				);
				if (!found) unmet.push(describeLocator(w.locator));
			}
			if (seen) {
				const done = (await this.requests()).some(
					(e) =>
						!seen.has(e.id) &&
						matches(e.url) &&
						e.finished &&
						!e.failed &&
						(w.status === undefined || e.status === w.status),
				);
				if (!done) unmet.push(`a response from ${String(w.response)}`);
			}
			if (unmet.length === 0) {
				this.say(`waited ${((Date.now() - start) / 1000).toFixed(1)}s`);
				return;
			}
			if (Date.now() - start >= timeout)
				throw new GlassTabError(`waited ${timeout / 1000}s for ${unmet.join(", ")}`);
			await sleep(w.response ? 1000 : 500);
		}
	}

	private async downloads(): Promise<Array<{ id: string; name: string; state: string }>> {
		const r = await this.call("list_browser_downloads");
		return Array.isArray(r.downloads)
			? (r.downloads as Array<{ id: string; name: string; state: string }>)
			: [];
	}

	/** Waits for the next download the page starts to finish. It is kept in the daemon's downloads folder. */
	async waitForDownload(
		timeoutMs = 120_000,
		before?: ReadonlySet<string>,
	): Promise<{ downloadId: string; name: string }> {
		const known = before ?? new Set((await this.downloads()).map((d) => d.id));
		const end = Date.now() + timeoutMs;
		for (;;) {
			const fresh = (await this.downloads()).find((d) => !known.has(d.id));
			if (fresh?.state === "done") {
				this.say(`downloaded ${fresh.name}`);
				return { downloadId: fresh.id, name: fresh.name };
			}
			if (fresh && fresh.state !== "running")
				throw new GlassTabError(`the download of ${fresh.name} ended ${fresh.state}`);
			if (Date.now() >= end)
				throw new GlassTabError(`no download finished within ${timeoutMs / 1000}s`);
			await sleep(500);
		}
	}

	/** Clicks what starts a download and saves the file here. Returns where it went. */
	async download(l: Locator, savePath: string, timeoutMs = 120_000): Promise<string> {
		const before = new Set((await this.downloads()).map((d) => d.id));
		await this.click(l);
		const { downloadId } = await this.waitForDownload(timeoutMs, before);
		return this.save(downloadId, savePath);
	}

	/** Copies a file the daemon keeps (a download of this tab) to this machine. */
	async save(downloadId: string, savePath: string): Promise<string> {
		await writeFile(savePath, new Uint8Array());
		let offset = 0;
		for (;;) {
			const r = await this.call("read_browser_file", { downloadId, offset, maxBytes: READ });
			await appendFile(savePath, Buffer.from(String(r.data ?? ""), "base64"));
			if (r.next === null || r.next === undefined) break;
			offset = Number(r.next);
		}
		this.say(`saved ${savePath}`);
		return savePath;
	}

	// Page plugins -------------------------------------------------------------------------------------------------

	/** Runs a page plugin's action on this tab and waits for it to finish. Throws when it does not complete. */
	async runAction(
		plugin: string,
		action: string,
		input: Result = {},
		timeoutMs = 600_000,
	): Promise<Result> {
		const started = await this.call("run_page_action", { plugin, action, input });
		const runId = String((started.run as Result | undefined)?.id ?? started.runId ?? "");
		if (!runId)
			throw new GlassTabError(`run_page_action gave no run id: ${JSON.stringify(started)}`);
		const end = Date.now() + timeoutMs;
		for (;;) {
			const waited = await this.call("wait_page_run", {
				runId,
				timeoutMs: Math.max(1000, Math.min(60_000, end - Date.now())),
			});
			const run = (waited.run ?? waited) as Result;
			if (run.status === "completed") {
				this.say(`ran ${plugin}.${action}`);
				return run;
			}
			if (run.status === "failed" || run.status === "cancelled")
				throw new GlassTabError(
					`${plugin}.${action} ${String(run.status)}: ${String(run.reason ?? "")}`,
				);
			if (Date.now() >= end)
				throw new GlassTabError(`${plugin}.${action} did not finish within ${timeoutMs / 1000}s`);
		}
	}

	// The rest -----------------------------------------------------------------------------------------------------

	/** Runs JavaScript in the page and returns its value. */
	async evaluate<T = unknown>(expression: string): Promise<T> {
		const r = await this.call("evaluate_browser", { expression });
		if (r.exception)
			throw new GlassTabError(`the page threw: ${JSON.stringify(r.exception).slice(0, 500)}`);
		return r.value as T;
	}

	/** The page now, as an image, saved here. */
	async screenshot(savePath: string): Promise<void> {
		const content = await this.rpc("capture_browser_screenshot", {});
		const image = content.find((c) => c.type === "image")?.data;
		if (!image) throw new GlassTabError("no screenshot: the tab gave no picture");
		await writeFile(savePath, Buffer.from(image, "base64"));
		this.say(`screenshot ${savePath}`);
	}

	/** Stops until the person presses Enter in the terminal: to pick a result, solve a check, look. */
	async pause(message: string): Promise<void> {
		const terminal = createInterface({ input: process.stdin, output: process.stdout });
		try {
			await terminal.question(`\n  paused: ${message}\n    press Enter to go on... `);
		} finally {
			terminal.close();
		}
		this.say("resumed");
	}
}
