// Chrome's windows: their size and bringing a tab's window to the front.
//
// Size: a person or an agent picks one window size (`set_window_size`). It is kept in `<home>/window.json`
// (`{ "width": n, "height": n }`, written atomically) and set on every Chrome window that holds one of the
// daemon's tabs through CDP (`Browser.getWindowForTarget`, `Browser.setWindowBounds`): once when it is chosen, and
// again whenever the daemon takes a profile's Chrome. No file: the window is left as it is. Sizes are the whole
// window's, in CSS pixels; Chrome may clamp a size to the screen, so what is answered is what Chrome reports.
//
// Focus: `focusTab` brings the tab to the front of its window (`Target.activateTarget`), takes the window out of
// minimized, and then asks the desktop to raise Chrome: `osascript` on macOS, `xdotool` on Linux. When neither is
// there, or the desktop refuses, focus degrades quietly: the tab is still in front of its own window.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorText } from "../domain/browser.js";
import type { CdpPort } from "./cdp.js";
import { DEFAULT_PROFILE } from "./profiles.js";

export const WINDOW_LIMITS = {
	minWidth: 400,
	maxWidth: 3840,
	minHeight: 300,
	maxHeight: 2400,
} as const;

export interface WindowSize {
	width: number;
	height: number;
}

/** A window as Chrome reports it (`Browser.Bounds`, with its id). */
export interface WindowBounds {
	windowId: number;
	left?: number;
	top?: number;
	width?: number;
	height?: number;
	windowState?: string;
}

/** The front tab's page: its size, and the screen and window around it, read from the page. */
export interface PageSize {
	width: number;
	height: number;
	outerWidth: number;
	outerHeight: number;
	availWidth: number;
	availHeight: number;
}

/** A window of a profile's Chrome: its window ids are that Chrome's own. */
export type ProfileWindow = WindowBounds & { profile: string };

/** What the window is now: the saved size, each window holding a tab, and the front tab's page size. */
export interface WindowReport {
	saved: WindowSize | null;
	windows: Array<ProfileWindow>;
	page: { width: number; height: number } | null;
}

/** Why `width` and `height` are not a window size, in plain words; null: they are. Pure. */
export function windowSizeProblem(width: unknown, height: unknown): string | null {
	const { minWidth, maxWidth, minHeight, maxHeight } = WINDOW_LIMITS;
	if (typeof width !== "number" || !Number.isInteger(width) || width < minWidth || width > maxWidth)
		return `the width must be a whole number of pixels from ${minWidth} to ${maxWidth}`;
	if (
		typeof height !== "number" ||
		!Number.isInteger(height) ||
		height < minHeight ||
		height > maxHeight
	)
		return `the height must be a whole number of pixels from ${minHeight} to ${maxHeight}`;
	return null;
}

/** A window size from `{ width, height }`; anything else throws, saying why. Pure. */
export function parseWindowSize(value: unknown): WindowSize {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("invalid: a window size is { width, height }");
	const { width, height } = value as { width?: unknown; height?: unknown };
	const problem = windowSizeProblem(width, height);
	if (problem) throw new Error(`invalid: ${problem}`);
	return { width: width as number, height: height as number };
}

function clamp(value: number, low: number, high: number): number {
	return Math.min(high, Math.max(low, value));
}

/**
 * The window size for a viewer's page shape: the page keeps the viewer's aspect ratio and size, scaled down only
 * as far as needed for the whole window to fit the screen. `frame` is what the window adds around its page. Held
 * to the limits. Pure.
 */
export function fitWindow(
	viewer: WindowSize,
	screen: { availWidth: number; availHeight: number; frameWidth: number; frameHeight: number },
): WindowSize {
	const { minWidth, maxWidth, minHeight, maxHeight } = WINDOW_LIMITS;
	if (!(viewer.width > 0 && viewer.height > 0)) throw new Error("invalid: the viewer has no size");
	const frameWidth = clamp(Math.round(screen.frameWidth) || 0, 0, 400);
	const frameHeight = clamp(Math.round(screen.frameHeight) || 0, 0, 400);
	const roomWidth = Math.max(1, screen.availWidth - frameWidth);
	const roomHeight = Math.max(1, screen.availHeight - frameHeight);
	const scale = Math.min(1, roomWidth / viewer.width, roomHeight / viewer.height);
	return {
		width: clamp(Math.floor(viewer.width * scale) + frameWidth, minWidth, maxWidth),
		height: clamp(Math.floor(viewer.height * scale) + frameHeight, minHeight, maxHeight),
	};
}

// The file -----------------------------------------------------------------------------------------------------

export function windowFile(state: string): string {
	return join(state, "window.json");
}

/** The saved size. None, or a file that is not one: null, and the window is left as it is. */
export function readWindowSize(state: string): WindowSize | null {
	let text: string;
	try {
		text = readFileSync(windowFile(state), "utf8");
	} catch {
		return null;
	}
	try {
		return parseWindowSize(JSON.parse(text));
	} catch {
		return null;
	}
}

/** Saves the size, atomically: a temporary file renamed over it. */
export function writeWindowSize(state: string, size: WindowSize): void {
	const checked = parseWindowSize(size);
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const file = windowFile(state);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ width: checked.width, height: checked.height })}\n`, {
		mode: 0o600,
	});
	renameSync(temp, file);
}

// Chrome -------------------------------------------------------------------------------------------------------

/** A browser command's own limit here. */
const COMMAND_MS = 3000;

type Bounds = Omit<WindowBounds, "windowId">;

function boundsOf(value: unknown): Bounds {
	const out: Bounds = {};
	if (typeof value !== "object" || value === null) return out;
	const b = value as Record<string, unknown>;
	for (const key of ["left", "top", "width", "height"] as const) {
		const v = b[key];
		if (typeof v === "number") out[key] = v;
	}
	if (typeof b.windowState === "string") out.windowState = b.windowState;
	return out;
}

/** Each window that holds one of `targets`, once, with its bounds now. A target Chrome does not place is skipped. */
export async function windowsOf(
	browser: CdpPort,
	targets: Iterable<string>,
): Promise<Array<WindowBounds>> {
	const found = new Map<number, WindowBounds>();
	for (const targetId of targets) {
		const answer = await browser
			.send<{ windowId?: unknown; bounds?: unknown }>(
				"Browser.getWindowForTarget",
				{ targetId },
				undefined,
				COMMAND_MS,
			)
			.catch(() => null);
		if (typeof answer?.windowId !== "number" || found.has(answer.windowId)) continue;
		found.set(answer.windowId, { windowId: answer.windowId, ...boundsOf(answer.bounds) });
	}
	return [...found.values()];
}

/**
 * Sets every window that holds one of `targets` to `size`: out of minimized, maximized or full screen first, then
 * the width and height, left and top as they are. Answers the bounds Chrome reports afterwards.
 */
export async function applyWindowSize(
	browser: CdpPort,
	targets: Iterable<string>,
	size: WindowSize,
): Promise<Array<WindowBounds>> {
	const { width, height } = parseWindowSize(size);
	const windows = await windowsOf(browser, targets);
	const out: Array<WindowBounds> = [];
	for (const window of windows) {
		const { windowId } = window;
		if (window.windowState && window.windowState !== "normal")
			await browser.send(
				"Browser.setWindowBounds",
				{ windowId, bounds: { windowState: "normal" } },
				undefined,
				COMMAND_MS,
			);
		await browser.send(
			"Browser.setWindowBounds",
			{ windowId, bounds: { width, height } },
			undefined,
			COMMAND_MS,
		);
		const after = await browser
			.send<{ bounds?: unknown }>("Browser.getWindowBounds", { windowId }, undefined, COMMAND_MS)
			.catch(() => null);
		out.push({ windowId, ...boundsOf(after?.bounds) });
	}
	return out;
}

export const PAGE_EXPRESSION =
	"({ width: innerWidth, height: innerHeight, outerWidth, outerHeight, availWidth: screen.availWidth, availHeight: screen.availHeight })";

/** The page's size and the screen around it, from an answer of `PAGE_EXPRESSION`. Null: not one. Pure. */
export function pageSizeOf(value: unknown): PageSize | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	const keys = [
		"width",
		"height",
		"outerWidth",
		"outerHeight",
		"availWidth",
		"availHeight",
	] as const;
	const out: Partial<PageSize> = {};
	for (const key of keys) {
		const n = v[key];
		if (typeof n !== "number" || !Number.isFinite(n)) return null;
		out[key] = n;
	}
	return out as PageSize;
}

// Focus --------------------------------------------------------------------------------------------------------

export interface RaiseResult {
	raised: boolean;
	/** Why it was not raised. */
	reason?: string;
}

/** Runs a command and answers whether it exited 0. */
export type RunCommand = (command: string, args: Array<string>) => { ok: boolean; error?: string };

function runCommand(command: string, args: Array<string>): { ok: boolean; error?: string } {
	const answer = spawnSync(command, args, { encoding: "utf8", timeout: 5000 });
	if (answer.error) return { ok: false, error: answer.error.message };
	if (answer.status !== 0)
		return { ok: false, error: (answer.stderr ?? "").trim() || `exit ${answer.status}` };
	return { ok: true };
}

/** The desktop command that raises the windows of process `pid`, or null when the platform has none. Pure. */
export function raiseCommand(
	platform: NodeJS.Platform,
	pid: number,
): { command: string; args: Array<string> } | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (platform === "darwin")
		return {
			command: "osascript",
			args: [
				"-e",
				`tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`,
			],
		};
	if (platform === "linux")
		return {
			command: "xdotool",
			args: ["search", "--onlyvisible", "--pid", String(pid), "windowactivate"],
		};
	return null;
}

/**
 * Asks the desktop to raise Chrome's windows (process `pid`). Never throws: no command for the platform, a missing
 * `osascript` or `xdotool`, or a refusal (no permission, no display) answers `raised: false` with the reason.
 */
export function raiseWindow(
	pid: number | null,
	platform: NodeJS.Platform = process.platform,
	run: RunCommand = runCommand,
): RaiseResult {
	if (pid === null) return { raised: false, reason: "the Chrome process is not known" };
	const command = raiseCommand(platform, pid);
	if (!command) return { raised: false, reason: `no window raise on ${platform}` };
	try {
		const answer = run(command.command, command.args);
		return answer.ok
			? { raised: true }
			: { raised: false, reason: `${command.command}: ${answer.error ?? "failed"}` };
	} catch (error) {
		return { raised: false, reason: `${command.command}: ${errorText(error)}` };
	}
}

export interface FocusOptions {
	/** Chrome's own process, for the desktop raise (chrome.ts `mainBrowserPid`). Null: no raise. */
	pid?: number | null;
	platform?: NodeJS.Platform;
	run?: RunCommand;
	/** Ask the desktop to raise the window too. Default true. */
	raise?: boolean;
}

export interface FocusResult extends RaiseResult {
	/** The tab is in front of its own window. */
	activated: boolean;
	windowId?: number;
}

/**
 * Brings a tab to the front: its window out of minimized, the tab in front of the window, then the window raised
 * on the desktop when it can be. Never throws for a desktop that will not raise it.
 */
export async function focusTab(
	browser: CdpPort,
	targetId: string,
	options: FocusOptions = {},
): Promise<FocusResult> {
	const [window] = await windowsOf(browser, [targetId]);
	if (window?.windowState === "minimized")
		await browser
			.send(
				"Browser.setWindowBounds",
				{ windowId: window.windowId, bounds: { windowState: "normal" } },
				undefined,
				COMMAND_MS,
			)
			.catch(() => {});
	const activated = await browser
		.send("Target.activateTarget", { targetId }, undefined, COMMAND_MS)
		.then(() => true)
		.catch(() => false);
	const raise =
		options.raise === false
			? { raised: false, reason: "not asked" }
			: raiseWindow(options.pid ?? null, options.platform, options.run);
	return { activated, ...(window ? { windowId: window.windowId } : {}), ...raise };
}

/** What focusing a tab by its id needs: the tabs (tabs.ts) and each profile's Chrome process (chrome.ts). */
export interface TabFocusPort {
	/** Marks the tab as the one in front. */
	focus(id: string): void;
	profileOf(id: string): string;
	browserCdp(profile: string): CdpPort | null;
	targetId(id: string): string;
	/** Chrome's own process on a profile (chrome.ts `mainBrowserPid` on its profile directory), or null. */
	browserPid(profile: string): number | null;
}

/**
 * Focuses tab `id`: marks it in front, then, with a window to show, brings it to the front of its window and asks
 * the desktop to raise Chrome's own process. Never throws for a browser or desktop that will not do it.
 */
export async function focusTabById(
	port: TabFocusPort,
	id: string,
	options: { headless?: boolean; platform?: NodeJS.Platform; run?: RunCommand } = {},
): Promise<FocusResult | null> {
	port.focus(id);
	if (options.headless) return null;
	const profile = port.profileOf(id);
	const cdp = port.browserCdp(profile);
	if (!cdp) return null;
	const focusOptions: FocusOptions = { pid: port.browserPid(profile) };
	if (options.platform) focusOptions.platform = options.platform;
	if (options.run) focusOptions.run = options.run;
	return await focusTab(cdp, port.targetId(id), focusOptions).catch(() => null);
}

// The control --------------------------------------------------------------------------------------------------

/** A profile's Chrome that runs, as the window control sets its windows. */
export interface WindowBrowser {
	profile: string;
	/** The browser's own connection. */
	cdp: CdpPort;
	/** Its tabs' page targets: target id to tab id. */
	targets: Map<string, string>;
}

/** What the window control needs of the tabs and their browsers (tabs.ts). */
export interface WindowPort {
	/** Each profile's Chrome that runs, or only `profile`'s. */
	browsers(profile?: string): Promise<Array<WindowBrowser>>;
	/** The tab in front, or another open one; null: none. */
	frontTab(): string | null;
	/** Evaluates an expression in a tab's page, answering its value. */
	evaluate(tabId: string, expression: string): Promise<unknown>;
}

/** The window port of a `Tabs` (tabs.ts). */
export function tabsWindowPort(tabs: {
	connectedBrowsers(): Array<{ profile: string; cdp: CdpPort }>;
	targetIds(profile?: string): Map<string, string>;
	frontTab(): string | null;
	evaluate(id: string, expression: string): Promise<unknown>;
}): WindowPort {
	return {
		async browsers(profile) {
			return tabs
				.connectedBrowsers()
				.filter((b) => profile === undefined || b.profile === profile)
				.map((b) => ({ profile: b.profile, cdp: b.cdp, targets: tabs.targetIds(b.profile) }));
		},
		frontTab() {
			return tabs.frontTab();
		},
		evaluate(tabId, expression) {
			return tabs.evaluate(tabId, expression);
		},
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

/** The saved window size, set on Chrome's windows. */
export class WindowControl {
	private readonly log: (line: string) => void;
	private readonly settleMs: number;

	constructor(
		private readonly state: string,
		private readonly port: WindowPort,
		options: { log?: (line: string) => void; settleMs?: number } = {},
	) {
		this.log = options.log ?? console.error;
		this.settleMs = options.settleMs ?? 2000;
	}

	saved(): WindowSize | null {
		return readWindowSize(this.state);
	}

	/** Saves `size` and sets it on the windows of every profile's Chrome; answers what Chrome did. */
	async set(size: unknown): Promise<WindowReport & { applied: boolean }> {
		const checked = parseWindowSize(size);
		writeWindowSize(this.state, checked);
		const browsers = await this.port.browsers();
		if (browsers.length === 0) return { saved: checked, windows: [], page: null, applied: false };
		const before = await this.page();
		const windows: Array<ProfileWindow> = [];
		for (const { profile, cdp, targets } of browsers)
			for (const window of await applyWindowSize(cdp, targets.keys(), checked))
				windows.push({ ...window, profile });
		const page = await this.settled(before);
		return {
			saved: checked,
			windows,
			page: page && { width: page.width, height: page.height },
			applied: true,
		};
	}

	/** The size for a viewer's page shape, fitted to the screen Chrome is on, saved and set. */
	async fit(viewer: WindowSize): Promise<WindowReport & { applied: boolean }> {
		if ((await this.port.browsers()).length === 0)
			throw new Error("detached: Chrome is not running");
		const page = await this.page();
		if (!page) throw new Error("no tab to read the screen from: open one first");
		return this.set(
			fitWindow(viewer, {
				availWidth: page.availWidth,
				availHeight: page.availHeight,
				frameWidth: page.outerWidth - page.width,
				frameHeight: page.outerHeight - page.height,
			}),
		);
	}

	/** Sets the saved size, if there is one, on each profile's windows (or only `profile`'s). Never throws. */
	async applySaved(profile?: string): Promise<void> {
		const size = this.saved();
		if (!size) return;
		let browsers: Array<WindowBrowser>;
		try {
			browsers = await this.port.browsers(profile);
		} catch (error) {
			this.log(`window: could not set the saved size: ${errorText(error)}`);
			return;
		}
		for (const browser of browsers) {
			const of = browser.profile === DEFAULT_PROFILE ? "" : `profile ${browser.profile}: `;
			try {
				const windows = await applyWindowSize(browser.cdp, browser.targets.keys(), size);
				const reported = windows.map((w) => `${w.width ?? "?"}x${w.height ?? "?"}`).join(", ");
				this.log(
					`window: ${of}set to ${size.width}x${size.height}${windows.length ? ` (Chrome reports ${reported})` : " (no window holds a tab yet)"}`,
				);
			} catch (error) {
				this.log(`window: ${of}could not set the saved size: ${errorText(error)}`);
			}
		}
	}

	/** The window now: the saved size, every profile's windows holding tabs, the front tab's page size. */
	async report(): Promise<WindowReport> {
		const saved = this.saved();
		const browsers = await this.port.browsers();
		if (browsers.length === 0) return { saved, windows: [], page: null };
		const windows: Array<ProfileWindow> = [];
		for (const { profile, cdp, targets } of browsers)
			for (const window of await windowsOf(cdp, targets.keys()))
				windows.push({ ...window, profile });
		const page = await this.page();
		return { saved, windows, page: page && { width: page.width, height: page.height } };
	}

	/** The window that holds a tab, with the saved size. Null: Chrome does not place it. */
	async ofTab(tabId: string): Promise<(Bounds & { saved: WindowSize | null }) | null> {
		for (const browser of await this.port.browsers()) {
			const target = [...browser.targets].find(([, id]) => id === tabId)?.[0];
			if (!target) continue;
			const [window] = await windowsOf(browser.cdp, [target]);
			if (!window) return null;
			const { windowId: _id, ...bounds } = window;
			return { ...bounds, saved: this.saved() };
		}
		return null;
	}

	private async page(): Promise<PageSize | null> {
		const tab = this.port.frontTab();
		if (!tab) return null;
		return pageSizeOf(await this.port.evaluate(tab, PAGE_EXPRESSION).catch(() => null));
	}

	/**
	 * The front tab's page once its size has settled after a resize: two reads alike, once it differs from `before`
	 * or after a moment; `settleMs` at most.
	 */
	private async settled(before: PageSize | null): Promise<PageSize | null> {
		const start = Date.now();
		const until = start + this.settleMs;
		let last = await this.page();
		while (Date.now() < until) {
			await sleep(100);
			const now = await this.page();
			const same = now?.width === last?.width && now?.height === last?.height;
			const moved = now?.width !== before?.width || now?.height !== before?.height;
			last = now;
			if (same && (moved || Date.now() - start > 500)) break;
		}
		return last;
	}
}
