import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isRefused } from "../domain/bodyMask.js";
import {
	BrowserError,
	type ConsoleEntry,
	type DownloadRecord,
	type NetworkEntry,
	REDACTED,
} from "../domain/browser.js";
import { FakeChrome, tempDir, tick, until } from "./fakes.test.js";
import { DEFAULT_PROFILE } from "./profiles.js";
import { downloadsDir } from "./state.js";
import type { TabLogSink } from "./tabLogs.js";
import { type TabHandle, Tabs, type Timers } from "./tabs.js";

const root = tempDir("tabs");
after(root.done);
let n = 0;

const SAMPLE = ["s3cr", "et-v4lue-xyz"].join("");
const PW = ["pass", "word"].join("");

class Sink implements TabLogSink {
	readonly consoleEntries: Array<[string, ConsoleEntry]> = [];
	readonly networkEntries: Array<[string, NetworkEntry]> = [];
	readonly opens: Array<string> = [];
	readonly closes: Array<string> = [];
	readonly downloadRecords: Array<DownloadRecord> = [];
	console(tabId: string, entry: ConsoleEntry): void {
		this.consoleEntries.push([tabId, entry]);
	}
	network(tabId: string, entry: NetworkEntry): void {
		this.networkEntries.push([tabId, entry]);
	}
	opened(tabId: string): void {
		this.opens.push(tabId);
	}
	closed(tabId: string): void {
		this.closes.push(tabId);
	}
	download(record: DownloadRecord): void {
		this.downloadRecords.push(record);
	}
}

class FakeTimers implements Timers {
	private next = 0;
	readonly pending = new Map<number, () => void>();
	set(run: () => void): unknown {
		const id = ++this.next;
		this.pending.set(id, run);
		return id;
	}
	clear(handle: unknown): void {
		this.pending.delete(handle as number);
	}
	fire(): void {
		for (const [id, run] of [...this.pending]) {
			this.pending.delete(id);
			run();
		}
	}
}

function setup(options: { start?: (profile: string) => Promise<unknown> } = {}) {
	const state = join(root.dir, `state-${++n}`);
	const sink = new Sink();
	const timers = new FakeTimers();
	const hooks: Array<string> = [];
	const tabs = new Tabs({
		state,
		logs: sink,
		log: () => {},
		pollMs: 0,
		timers,
		hooks: {
			attached: (tab: TabHandle) => hooks.push(`attached ${tab.id}`),
			detached: (tab: TabHandle, why: string) => hooks.push(`detached ${tab.id} ${why}`),
			released: (tab: TabHandle) => hooks.push(`released ${tab.id}`),
		},
		...(options.start ? { start: options.start } : {}),
	});
	return { state, sink, timers, tabs, hooks };
}

const NONE = { tabs: [], focused: null };

function code(error: unknown): string {
	return error instanceof BrowserError ? error.code : "other";
}

describe("Tabs: the registry", () => {
	it("takes every page of a browser as a tab", async () => {
		const { tabs, sink, hooks } = setup();
		const chrome = new FakeChrome("A");
		chrome.seed("https://example.com/one");
		chrome.seed("https://example.com/two");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		await until(() => tabs.list().length === 2);
		const list = tabs.list();
		assert.deepEqual(
			list.map((t) => [t.profile, t.url, t.attached]),
			[
				[DEFAULT_PROFILE, "https://example.com/one", true],
				[DEFAULT_PROFILE, "https://example.com/two", true],
			],
		);
		assert.ok(list.every((t) => /^[a-z0-9]{6}$/.test(t.id)));
		assert.deepEqual(sink.opens.sort(), list.map((t) => t.id).sort());
		assert.ok(chrome.sent.includes("Target.setAutoAttach"));
		assert.ok(chrome.sent.includes("Browser.setDownloadBehavior"));
		assert.equal(hooks.filter((h) => h.startsWith("attached")).length, 2);
		assert.ok(tabs.connected);
		assert.equal(tabs.debuggingPort(), 9222);
		tabs.dispose();
	});

	it("opens a tab, loads it and brings it to the front", async () => {
		const { tabs } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await tabs.open("https://example.com/new", { focus: true });
		assert.equal(tab.url, "https://example.com/new");
		assert.equal(tab.title, "title of https://example.com/new");
		assert.equal(tabs.focused(), tab.id);
		assert.equal(tabs.get(tab.id).focused, true);
		assert.ok(chrome.sent.some((s) => s.startsWith("Target.activateTarget")));
		await assert.rejects(tabs.open("file:///etc/hosts"), (e) => code(e) === "invalid");
		await assert.rejects(
			tabs.open("https://example.com", { id: "BAD ID" }),
			(e) => code(e) === "invalid",
		);
		tabs.dispose();
	});

	it("masks secrets in the addresses it lists, and keeps them in tabs.json", async () => {
		const { tabs } = setup();
		const chrome = new FakeChrome("A");
		chrome.seed(`https://example.com/cb?code=${SAMPLE}`);
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		await until(() => tabs.list().length === 1);
		assert.equal(tabs.list()[0]?.url, `https://example.com/cb?code=${REDACTED}`);
		assert.equal(tabs.known()[0]?.url, `https://example.com/cb?code=${SAMPLE}`);
		tabs.dispose();
	});

	it("closes a tab and forgets it", async () => {
		const { tabs, sink, hooks } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await tabs.open("https://example.com");
		tabs.close(tab.id);
		assert.deepEqual(tabs.list(), []);
		assert.ok(sink.closes.includes(tab.id));
		assert.ok(hooks.includes(`released ${tab.id}`));
		assert.throws(
			() => tabs.get(tab.id),
			(e) => code(e) === "tab-not-found",
		);
		tabs.dispose();
	});

	it("keeps popups as tabs of their own, naming the opener", async () => {
		const { tabs } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const opener = await tabs.open("https://example.com");
		const openerTarget = tabs.handle(opener.id).targetId;
		chrome.popup(openerTarget, "https://example.com/popup");
		await until(() => tabs.list().length === 2);
		const popups = tabs.popups(opener.id);
		assert.equal(popups.length, 1);
		assert.equal(popups[0]?.openerId, opener.id);
		tabs.dispose();
	});

	it("evaluates in a tab's page", async () => {
		const { tabs } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await tabs.open("https://example.com");
		assert.equal(await tabs.evaluate(tab.id, "1 + 1"), "1 + 1");
		tabs.dispose();
	});
});

describe("Tabs: console, network, frames, dialogs", () => {
	async function opened() {
		const t = setup();
		const chrome = new FakeChrome("A");
		await t.tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await t.tabs.open("https://example.com/app");
		const target = t.tabs.handle(tab.id).targetId;
		return { ...t, chrome, tab, target };
	}

	it("keeps console entries masked, filtered and passed to the logs", async () => {
		const { tabs, chrome, tab, target, sink } = await opened();
		chrome.pageEvent(target, "Runtime.consoleAPICalled", {
			type: "log",
			args: [
				{ type: "string", value: "auth" },
				{ type: "string", value: `Bearer ${SAMPLE}` },
			],
			stackTrace: {
				callFrames: [{ url: "https://example.com/app.js", lineNumber: 3, columnNumber: 7 }],
			},
		});
		chrome.pageEvent(target, "Runtime.consoleAPICalled", {
			type: "warning",
			args: [
				{ type: "number", value: 42 },
				{ type: "object", description: "Object" },
			],
		});
		chrome.pageEvent(target, "Runtime.exceptionThrown", {
			exceptionDetails: {
				text: "Uncaught",
				exception: { description: "TypeError: x is undefined" },
			},
		});
		chrome.pageEvent(target, "Log.entryAdded", {
			entry: { level: "error", text: "net::ERR_FAILED", url: "https://example.com/x" },
		});
		await until(() => tabs.consoleEntries(tab.id).entries.length === 4);
		const all = tabs.consoleEntries(tab.id);
		assert.deepEqual(
			all.entries.map((e) => [e.level, e.source, e.text]),
			[
				["log", "console", `auth Bearer ${REDACTED}`],
				["warning", "console", "42 Object"],
				["error", "exception", "TypeError: x is undefined"],
				["error", "browser", "net::ERR_FAILED"],
			],
		);
		assert.equal(all.entries[0]?.line, 3);
		assert.equal(all.next, 4);
		assert.equal(tabs.consoleEntries(tab.id, { level: "error" }).entries.length, 2);
		assert.equal(tabs.consoleEntries(tab.id, { since: 3 }).entries.length, 1);
		assert.equal(tabs.consoleEntries(tab.id, { text: "typeerror" }).entries.length, 1);
		assert.equal(tabs.consoleEntries(tab.id, { limit: 1 }).entries[0]?.seq, 4);
		assert.equal(sink.consoleEntries.length, 4);
		assert.ok(!JSON.stringify(sink.consoleEntries).includes(SAMPLE));
		tabs.dispose();
	});

	it("follows requests, redirects and failures, with masked URLs and headers", async () => {
		const { tabs, chrome, tab, target, sink } = await opened();
		chrome.pageEvent(target, "Network.requestWillBeSent", {
			requestId: "R1",
			type: "Fetch",
			timestamp: 10,
			frameId: target,
			request: {
				url: `https://api.example.com/login?token=${SAMPLE}`,
				method: "POST",
				headers: { Authorization: `Bearer ${SAMPLE}`, "Content-Type": "application/json" },
				hasPostData: true,
			},
		});
		chrome.pageEvent(target, "Network.requestWillBeSent", {
			requestId: "R1",
			type: "Fetch",
			timestamp: 10.5,
			request: { url: "https://api.example.com/next", method: "GET", headers: {} },
			redirectResponse: { status: 302, statusText: "Found", headers: { Location: "/next" } },
		});
		chrome.pageEvent(target, "Network.responseReceived", {
			requestId: "R1",
			response: {
				status: 200,
				statusText: "OK",
				mimeType: "application/json",
				headers: { "Set-Cookie": `sid=${SAMPLE}` },
			},
		});
		chrome.pageEvent(target, "Network.loadingFinished", {
			requestId: "R1",
			timestamp: 11,
			encodedDataLength: 321,
		});
		chrome.pageEvent(target, "Network.requestWillBeSent", {
			requestId: "R2",
			type: "Image",
			timestamp: 12,
			request: { url: "https://cdn.example.com/a.png", method: "GET", headers: {} },
		});
		chrome.pageEvent(target, "Network.loadingFailed", {
			requestId: "R2",
			timestamp: 12.25,
			errorText: "net::ERR_BLOCKED",
		});
		await until(() => tabs.networkEntries(tab.id).entries.filter((e) => e.finished).length === 3);
		const read = tabs.networkEntries(tab.id, { headers: true });
		const [hop, final, image] = read.entries;
		assert.equal(hop?.id, "R1");
		assert.equal(hop?.url, `https://api.example.com/login?token=${REDACTED}`);
		assert.equal(hop?.status, 302);
		assert.equal(hop?.redirectedTo, "https://api.example.com/next");
		assert.equal(hop?.durationMs, 500);
		assert.equal(hop?.requestHeaders?.authorization, REDACTED);
		assert.equal(final?.id, "R1:1");
		assert.equal(final?.status, 200);
		assert.equal(final?.encodedBytes, 321);
		assert.equal(final?.durationMs, 500);
		assert.equal(final?.responseHeaders?.["set-cookie"], REDACTED);
		assert.equal(image?.failed, true);
		assert.equal(image?.errorText, "net::ERR_BLOCKED");
		assert.equal(tabs.networkEntries(tab.id, { failed: true }).entries.length, 1);
		assert.equal(tabs.networkEntries(tab.id, { type: "image" }).entries.length, 1);
		assert.equal(tabs.networkEntries(tab.id).entries[0]?.requestHeaders, undefined);
		assert.equal(sink.networkEntries.length, 3);
		assert.ok(!JSON.stringify(sink.networkEntries).includes(SAMPLE));
		// The tab's log keeps no headers, not even masked ones.
		for (const [, logged] of sink.networkEntries) {
			assert.equal("requestHeaders" in logged, false);
			assert.equal("responseHeaders" in logged, false);
		}
		tabs.dispose();
	});

	it("reads response and request bodies masked whole, and refuses the rest", async () => {
		const { tabs, chrome, tab, target } = await opened();
		chrome.pageEvent(target, "Network.requestWillBeSent", {
			requestId: "R1",
			type: "XHR",
			timestamp: 1,
			request: {
				url: "https://api.example.com/session",
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				hasPostData: true,
			},
		});
		chrome.pageEvent(target, "Network.responseReceived", {
			requestId: "R1",
			response: { status: 200, mimeType: "application/json", headers: {} },
		});
		chrome.pageEvent(target, "Network.loadingFinished", { requestId: "R1", timestamp: 2 });
		chrome.pageEvent(target, "Network.requestWillBeSent", {
			requestId: "R2",
			type: "Image",
			timestamp: 3,
			request: { url: "https://cdn.example.com/a.png", method: "GET", headers: {} },
		});
		chrome.pageEvent(target, "Network.responseReceived", {
			requestId: "R2",
			response: { status: 200, mimeType: "image/png", headers: {} },
		});
		chrome.pageEvent(target, "Network.loadingFinished", { requestId: "R2", timestamp: 4 });
		await until(() => tabs.networkEntries(tab.id).entries.filter((e) => e.finished).length === 2);
		chrome.bodies.set("R1", { body: JSON.stringify({ user: "ada", session_token: SAMPLE }) });
		chrome.postData.set("R1", `user=ada&${PW}=${SAMPLE}`);
		const response = await tabs.responseBody(tab.id, "R1");
		assert.ok(!isRefused(response));
		assert.deepEqual(JSON.parse(response.text), { user: "ada", session_token: REDACTED });
		const request = await tabs.requestBody(tab.id, "R1");
		assert.ok(!isRefused(request));
		assert.equal(request.text, `user=ada&${PW}=${REDACTED}`);
		assert.ok(isRefused(await tabs.responseBody(tab.id, "R2")));
		assert.ok(isRefused(await tabs.requestBody(tab.id, "R2")));
		chrome.bodies.set("R1", {
			body: Buffer.from(JSON.stringify({ apiKey: SAMPLE })).toString("base64"),
			base64Encoded: true,
		});
		const decoded = await tabs.responseBody(tab.id, "R1");
		assert.ok(!isRefused(decoded) && !decoded.text.includes(SAMPLE));
		await assert.rejects(tabs.responseBody(tab.id, "nope"), (e) => code(e) === "invalid");
		chrome.bodies.delete("R1");
		await assert.rejects(tabs.responseBody(tab.id, "R1"), /no longer in Chrome/);
		tabs.dispose();
	});

	it("follows frames", async () => {
		const { tabs, chrome, tab, target } = await opened();
		chrome.pageEvent(target, "Page.frameAttached", { frameId: "F2", parentFrameId: target });
		chrome.pageEvent(target, "Page.frameNavigated", {
			frame: {
				id: "F2",
				parentId: target,
				url: `https://ads.example.com/?sig=${SAMPLE}`,
				name: "ad",
			},
		});
		chrome.pageEvent(target, "Page.frameAttached", { frameId: "F3", parentFrameId: target });
		await until(() => tabs.frames(tab.id).length === 3);
		const frames = tabs.frames(tab.id);
		assert.equal(frames[0]?.id, target);
		assert.deepEqual(frames[1], {
			id: "F2",
			parentId: target,
			url: `https://ads.example.com/?sig=${REDACTED}`,
			name: "ad",
		});
		chrome.pageEvent(target, "Page.frameDetached", { frameId: "F3" });
		await until(() => tabs.frames(tab.id).length === 2);
		tabs.dispose();
	});

	it("shows an open dialog and answers it", async () => {
		const { tabs, chrome, tab, target } = await opened();
		await assert.rejects(tabs.answerDialog(tab.id, true), /no dialog open/);
		chrome.pageEvent(target, "Page.javascriptDialogOpening", {
			type: "prompt",
			message: "Your name?",
			defaultPrompt: "ada",
		});
		await until(() => tabs.dialog(tab.id) !== null);
		assert.equal(tabs.get(tab.id).dialog?.type, "prompt");
		assert.equal(tabs.dialog(tab.id)?.defaultPrompt, "ada");
		await tabs.answerDialog(tab.id, true, "grace");
		const call = chrome.calls.find((c) => c.method === "Page.handleJavaScriptDialog");
		assert.deepEqual(call?.params, { accept: true, promptText: "grace" });
		assert.equal(call?.sessionId, chrome.sessionOf(target));
		assert.equal(tabs.dialog(tab.id), null);
		tabs.dispose();
	});
});

describe("Tabs: downloads", () => {
	it("moves a finished download into a folder of its own and logs it", async () => {
		const { tabs, state, sink } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await tabs.open("https://example.com");
		const target = tabs.handle(tab.id).targetId;
		const incoming = join(downloadsDir(state), "incoming");
		mkdirSync(incoming, { recursive: true });
		writeFileSync(join(incoming, "G-1"), "report");
		chrome.event("Browser.downloadWillBegin", {
			guid: "G-1",
			frameId: target,
			url: `https://example.com/report.csv?token=${SAMPLE}`,
			suggestedFilename: "../report.csv",
		});
		await until(() => tabs.downloads().length === 1);
		assert.ok(tabs.downloading(DEFAULT_PROFILE));
		const running = tabs.downloads(tab.id)[0];
		assert.equal(running?.name, "report.csv");
		assert.equal(running?.state, "running");
		assert.equal(running?.mimeType, "text/csv");
		chrome.event("Browser.downloadProgress", {
			guid: "G-1",
			receivedBytes: 6,
			totalBytes: 6,
			state: "completed",
		});
		await until(() => tabs.downloads()[0]?.state === "done");
		const done = tabs.downloads()[0];
		assert.equal(done?.path, join(downloadsDir(state), `${tab.id}-dl-1`, "report.csv"));
		assert.equal(readFileSync(done?.path ?? "", "utf8"), "report");
		assert.ok(!tabs.downloading(DEFAULT_PROFILE));
		assert.equal(sink.downloadRecords[0]?.state, "completed");
		assert.ok(!(sink.downloadRecords[0]?.url ?? "").includes(SAMPLE));
		tabs.dispose();
	});

	it("cancels a running download, and marks a cancelled one failed", async () => {
		const { tabs } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await tabs.open("https://example.com");
		const target = tabs.handle(tab.id).targetId;
		chrome.event("Browser.downloadWillBegin", {
			guid: "G-2",
			frameId: target,
			url: "https://example.com/big.zip",
			suggestedFilename: "big.zip",
		});
		await until(() => tabs.downloads().length === 1);
		const id = tabs.downloads()[0]?.id ?? "";
		await tabs.cancelDownload(tab.id, id);
		assert.ok(
			chrome.calls.some((c) => c.method === "Browser.cancelDownload" && c.params.guid === "G-2"),
		);
		chrome.event("Browser.downloadProgress", { guid: "G-2", receivedBytes: 1, state: "canceled" });
		await until(() => tabs.downloads()[0]?.state === "failed");
		await assert.rejects(tabs.cancelDownload(tab.id, "nope"), (e) => code(e) === "invalid");
		tabs.dispose();
	});
});

describe("Tabs: browsers going and coming back", () => {
	it("reports tabs detached while Chrome is gone, and reopens them with their ids in a fresh one", async () => {
		const { tabs, hooks } = setup();
		const first = new FakeChrome("A");
		await tabs.connect({ cdp: first.cdp, port: 9222 }, NONE, false);
		const one = await tabs.open("https://example.com/one");
		const two = await tabs.open("https://example.com/two", { focus: true });
		first.quit();
		assert.deepEqual(
			tabs.list().map((t) => t.attached),
			[false, false],
		);
		assert.throws(
			() => tabs.handle(one.id),
			(e) => code(e) === "detached",
		);
		await assert.rejects(tabs.open("https://example.com"), (e) => code(e) === "detached");
		assert.ok(hooks.some((h) => h.startsWith(`detached ${one.id}`)));
		const second = new FakeChrome("B");
		second.seed("about:blank");
		await tabs.connect({ cdp: second.cdp, port: 9333 }, tabs.saved(), true);
		await until(() => tabs.list().every((t) => t.attached));
		assert.deepEqual(
			tabs
				.list()
				.map((t) => [t.id, t.url])
				.sort(),
			[
				[one.id, "https://example.com/one"],
				[two.id, "https://example.com/two"],
			].sort(),
		);
		// The fresh browser's own first page gave way.
		assert.ok(second.sent.includes("Target.closeTarget BT1"));
		assert.equal(tabs.focused(), two.id);
		tabs.dispose();
	});

	it("keeps saved ids when a restarted daemon attaches to a Chrome that kept running", async () => {
		const { tabs, sink } = setup();
		const chrome = new FakeChrome("A");
		const kept = chrome.seed("https://example.com/kept");
		const saved = {
			tabs: [
				{ id: "keptone", url: "https://example.com/kept", targetId: kept },
				{ id: "closedone", url: "https://example.com/closed", targetId: "GONE" },
				{ id: "pendingone", url: "https://example.com/pending", pending: true as const },
			],
			focused: "keptone",
		};
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, saved, false);
		await until(() => tabs.list().length === 2);
		const ids = tabs
			.list()
			.map((t) => t.id)
			.sort();
		assert.deepEqual(ids, ["keptone", "pendingone"]);
		assert.ok(sink.closes.includes("closedone"));
		assert.equal(tabs.focused(), "keptone");
		tabs.dispose();
	});

	it("holds a destroyed tab: closed for good after the hold, or kept when the browser goes too", async () => {
		const { tabs, timers, sink } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const byHand = await tabs.open("https://example.com/hand");
		chrome.destroy(tabs.handle(byHand.id).targetId);
		await until(() => tabs.list().length === 0);
		assert.ok(tabs.known().some((t) => t.id === byHand.id));
		timers.fire();
		assert.ok(sink.closes.includes(byHand.id));
		assert.ok(!tabs.known().some((t) => t.id === byHand.id));

		const quitting = await tabs.open("https://example.com/quit");
		chrome.destroy(tabs.handle(quitting.id).targetId);
		await until(() => tabs.list().length === 0);
		chrome.quit();
		assert.deepEqual(
			tabs.list().map((t) => [t.id, t.attached]),
			[[quitting.id, false]],
		);
		assert.ok(!sink.closes.includes(quitting.id));
		tabs.dispose();
	});

	it("reconciles with what Chrome has: adopts unattached pages, drops vanished ones", async () => {
		const { tabs } = setup();
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const gone = await tabs.open("https://example.com/gone");
		chrome.pages.delete(tabs.handle(gone.id).targetId);
		chrome.seed("https://example.com/unattached");
		const result = await tabs.reconcile();
		assert.deepEqual(result.dropped, [gone.id]);
		assert.equal(result.adopted.length, 1);
		assert.deepEqual(
			tabs.list().map((t) => t.url),
			["https://example.com/unattached"],
		);
		tabs.dispose();
	});
});

describe("Tabs: profiles", () => {
	it("holds each profile's Chrome; ids are unique and one profile going leaves the other", async () => {
		const browsers = new Map<string, FakeChrome>();
		const t = setup({
			async start(profile) {
				const fake = new FakeChrome(profile === "work" ? "W" : "X");
				browsers.set(profile, fake);
				await t.tabs.connectProfile(profile, { cdp: fake.cdp, port: 9400 }, NONE, true);
			},
		});
		const main = new FakeChrome("A");
		await t.tabs.connect({ cdp: main.cdp, port: 9222 }, NONE, false);
		const a = await t.tabs.open("https://example.com/a");
		const w = await t.tabs.open("https://example.com/w", { profile: "work" });
		assert.equal(w.profile, "work");
		assert.notEqual(a.id, w.id);
		assert.equal(t.tabs.profileOf(w.id), "work");
		assert.deepEqual(
			t.tabs
				.connectedBrowsers()
				.map((b) => b.profile)
				.sort(),
			[DEFAULT_PROFILE, "work"],
		);
		assert.deepEqual(t.tabs.saved().tabs.find((x) => x.id === w.id)?.profile, "work");
		t.tabs.disconnectProfile("work");
		assert.equal(t.tabs.get(w.id).attached, false);
		assert.equal(t.tabs.get(a.id).attached, true);
		t.tabs.disconnectProfile("work", { clear: true });
		assert.throws(
			() => t.tabs.get(w.id),
			(e) => code(e) === "tab-not-found",
		);
		assert.ok(t.sink.closes.includes(w.id));
		assert.equal(t.tabs.list().length, 1);
		t.tabs.dispose();
		await tick();
		assert.ok(t.hooks.includes(`released ${a.id}`));
	});
});

describe("Tabs: disk", () => {
	it("numbers downloads on from the folders already there", async () => {
		const { tabs, state } = setup();
		mkdirSync(join(downloadsDir(state), "old-dl-41"), { recursive: true });
		const fresh = new Tabs({ state, pollMs: 0, log: () => {} });
		tabs.dispose();
		const chrome = new FakeChrome("A");
		await fresh.connect({ cdp: chrome.cdp, port: 9222 }, NONE, false);
		const tab = await fresh.open("https://example.com");
		chrome.event("Browser.downloadWillBegin", {
			guid: "G-9",
			frameId: fresh.handle(tab.id).targetId,
			url: "https://example.com/f.txt",
			suggestedFilename: "f.txt",
		});
		await until(() => fresh.downloads().length === 1);
		assert.equal(fresh.downloads()[0]?.id, `${tab.id}-dl-42`);
		assert.ok(existsSync(join(downloadsDir(state), "old-dl-41")));
		fresh.dispose();
	});
});
