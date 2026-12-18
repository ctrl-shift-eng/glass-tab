import assert from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FakeChrome, tempDir } from "./fakes.test.js";
import { Tabs } from "./tabs.js";
import {
	applyWindowSize,
	fitWindow,
	focusTab,
	focusTabById,
	pageSizeOf,
	parseWindowSize,
	raiseCommand,
	raiseWindow,
	readWindowSize,
	tabsWindowPort,
	WINDOW_LIMITS,
	WindowControl,
	windowFile,
	windowSizeProblem,
	windowsOf,
	writeWindowSize,
} from "./window.js";

const root = tempDir("window");
after(root.done);
let n = 0;

function state(): string {
	return join(root.dir, `state-${++n}`);
}

describe("window sizes", () => {
	it("checks sizes against the limits", () => {
		assert.equal(windowSizeProblem(1280, 800), null);
		assert.match(windowSizeProblem(WINDOW_LIMITS.minWidth - 1, 800) ?? "", /width/);
		assert.match(windowSizeProblem(1280, 10.5) ?? "", /height/);
		assert.match(windowSizeProblem("1280", 800) ?? "", /width/);
		assert.deepEqual(parseWindowSize({ width: 1280, height: 800 }), { width: 1280, height: 800 });
		assert.throws(() => parseWindowSize([1280, 800]), /invalid/);
	});

	it("fits a viewer's shape to the screen, keeping its ratio", () => {
		const screen = { availWidth: 1600, availHeight: 1000, frameWidth: 0, frameHeight: 100 };
		assert.deepEqual(fitWindow({ width: 1000, height: 600 }, screen), { width: 1000, height: 700 });
		assert.deepEqual(fitWindow({ width: 3200, height: 1800 }, screen), {
			width: 1600,
			height: 1000,
		});
		assert.throws(() => fitWindow({ width: 0, height: 10 }, screen), /no size/);
	});

	it("saves the size atomically, owner only, and reads only a valid file", () => {
		const s = state();
		assert.equal(readWindowSize(s), null);
		writeWindowSize(s, { width: 1280, height: 800 });
		assert.deepEqual(readWindowSize(s), { width: 1280, height: 800 });
		assert.equal(statSync(windowFile(s)).mode & 0o777, 0o600);
		writeFileSync(windowFile(s), JSON.stringify({ width: 5, height: 5 }));
		assert.equal(readWindowSize(s), null);
		assert.throws(() => writeWindowSize(s, { width: 5, height: 5 }), /invalid/);
	});

	it("reads a page size answer", () => {
		assert.equal(pageSizeOf(null), null);
		assert.equal(pageSizeOf({ width: 1 }), null);
		const full = {
			width: 1,
			height: 2,
			outerWidth: 3,
			outerHeight: 4,
			availWidth: 5,
			availHeight: 6,
		};
		assert.deepEqual(pageSizeOf(full), full);
	});
});

describe("Chrome windows over CDP", () => {
	it("finds each window that holds a tab once, and sets its size", async () => {
		const chrome = new FakeChrome("A");
		const t1 = chrome.seed("https://example.com/1");
		const t2 = chrome.seed("https://example.com/2");
		chrome.windows.set(1, { width: 900, height: 700, windowState: "maximized" });
		const found = await windowsOf(chrome.cdp, [t1, t2, "missing"]);
		assert.deepEqual(
			found.map((w) => w.windowId),
			[1],
		);
		const after = await applyWindowSize(chrome.cdp, [t1], { width: 1280, height: 800 });
		assert.deepEqual(after, [
			{ windowId: 1, left: 0, top: 0, width: 1280, height: 800, windowState: "normal" },
		]);
		const calls = chrome.calls.filter((c) => c.method === "Browser.setWindowBounds");
		assert.deepEqual(calls[0]?.params.bounds, { windowState: "normal" });
		assert.deepEqual(calls[1]?.params.bounds, { width: 1280, height: 800 });
	});

	it("brings a tab to the front: out of minimized, activated, raised when it can be", async () => {
		const chrome = new FakeChrome("A");
		const target = chrome.seed("https://example.com");
		chrome.windows.set(1, { width: 900, height: 700, windowState: "minimized" });
		const ran: Array<string> = [];
		const result = await focusTab(chrome.cdp, target, {
			pid: 4321,
			platform: "darwin",
			run: (command, args) => {
				ran.push(`${command} ${args.join(" ")}`);
				return { ok: true };
			},
		});
		assert.deepEqual(result, { activated: true, windowId: 1, raised: true });
		assert.equal(chrome.windows.get(1)?.windowState, "normal");
		assert.ok(chrome.sent.includes(`Target.activateTarget ${target}`));
		assert.match(ran[0] ?? "", /^osascript -e .*unix id is 4321/);
	});

	it("degrades quietly when the desktop cannot raise the window", async () => {
		const chrome = new FakeChrome("A");
		const target = chrome.seed("https://example.com");
		const result = await focusTab(chrome.cdp, target, {
			pid: 4321,
			platform: "linux",
			run: () => ({ ok: false, error: "spawnSync xdotool ENOENT" }),
		});
		assert.equal(result.activated, true);
		assert.equal(result.raised, false);
		assert.match(result.reason ?? "", /xdotool/);
		const noPid = await focusTab(chrome.cdp, target, {});
		assert.deepEqual([noPid.activated, noPid.raised], [true, false]);
	});
});

describe("focusing a tab by id", () => {
	it("raises the Chrome process of the tab's own profile", async () => {
		const chrome = new FakeChrome("A");
		const target = chrome.seed("https://example.com");
		const asked: Array<string> = [];
		const focused: Array<string> = [];
		const ran: Array<string> = [];
		const port = {
			focus: (id: string) => focused.push(id),
			profileOf: (id: string) => (id === "t1" ? "work" : "default"),
			browserCdp: (profile: string) => (profile === "work" ? chrome.cdp : null),
			targetId: () => target,
			browserPid(profile: string) {
				asked.push(profile);
				return 4321;
			},
		};
		const result = await focusTabById(port, "t1", {
			platform: "linux",
			run: (command, args) => {
				ran.push(`${command} ${args.join(" ")}`);
				return { ok: true };
			},
		});
		assert.deepEqual(focused, ["t1"]);
		assert.deepEqual(asked, ["work"]);
		assert.equal(result?.raised, true);
		assert.deepEqual(ran, ["xdotool search --onlyvisible --pid 4321 windowactivate"]);
		assert.ok(chrome.sent.includes(`Target.activateTarget ${target}`));
	});

	it("only marks the tab when headless or its browser is not running", async () => {
		const focused: Array<string> = [];
		let pidAsked = false;
		const port = {
			focus: (id: string) => focused.push(id),
			profileOf: () => "default",
			browserCdp: () => null,
			targetId: () => "x",
			browserPid() {
				pidAsked = true;
				return 1;
			},
		};
		assert.equal(await focusTabById(port, "t1", { headless: true }), null);
		assert.equal(await focusTabById(port, "t2"), null);
		assert.deepEqual(focused, ["t1", "t2"]);
		assert.equal(pidAsked, false);
	});
});

describe("raising windows", () => {
	it("names the desktop command per platform", () => {
		assert.equal(raiseCommand("darwin", 10)?.command, "osascript");
		assert.deepEqual(raiseCommand("linux", 10), {
			command: "xdotool",
			args: ["search", "--onlyvisible", "--pid", "10", "windowactivate"],
		});
		assert.equal(raiseCommand("win32", 10), null);
		assert.equal(raiseCommand("darwin", -1), null);
	});

	it("never throws", () => {
		assert.deepEqual(raiseWindow(null, "darwin"), {
			raised: false,
			reason: "the Chrome process is not known",
		});
		assert.equal(raiseWindow(5, "win32").raised, false);
		const thrown = raiseWindow(5, "linux", () => {
			throw new Error("boom");
		});
		assert.deepEqual(thrown, { raised: false, reason: "xdotool: boom" });
	});
});

describe("WindowControl", () => {
	it("saves a size and sets it on every window holding a tab", async () => {
		const s = state();
		const tabs = new Tabs({ state: s, pollMs: 0, log: () => {} });
		const chrome = new FakeChrome("A");
		await tabs.connect({ cdp: chrome.cdp, port: 9222 }, { tabs: [], focused: null }, false);
		const tab = await tabs.open("https://example.com", { focus: true });
		const logs: Array<string> = [];
		const control = new WindowControl(s, tabsWindowPort(tabs), {
			log: (l) => logs.push(l),
			settleMs: 0,
		});
		const report = await control.set({ width: 1300, height: 900 });
		assert.equal(report.applied, true);
		assert.deepEqual(report.saved, { width: 1300, height: 900 });
		assert.equal(report.windows[0]?.width, 1300);
		assert.equal(report.windows[0]?.profile, "default");
		assert.deepEqual(report.page, { width: 1180, height: 700 });
		assert.deepEqual(readWindowSize(s), { width: 1300, height: 900 });
		const ofTab = await control.ofTab(tab.id);
		assert.equal(ofTab?.width, 1300);
		chrome.windows.set(1, { width: 500, height: 500, windowState: "normal" });
		await control.applySaved();
		assert.equal(chrome.windows.get(1)?.width, 1300);
		assert.match(logs[0] ?? "", /set to 1300x900/);
		const fitted = await control.fit({ width: 800, height: 600 });
		assert.deepEqual(fitted.saved, { width: 820, height: 700 });
		const now = await control.report();
		assert.equal(now.windows.length, 1);
		tabs.dispose();
	});

	it("saves the size even with no Chrome running", async () => {
		const s = state();
		const control = new WindowControl(
			s,
			{ browsers: async () => [], frontTab: () => null, evaluate: async () => null },
			{ log: () => {} },
		);
		const report = await control.set({ width: 1280, height: 800 });
		assert.deepEqual(report, {
			saved: { width: 1280, height: 800 },
			windows: [],
			page: null,
			applied: false,
		});
		await assert.rejects(control.fit({ width: 800, height: 600 }), /detached/);
	});
});
