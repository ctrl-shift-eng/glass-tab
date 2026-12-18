// The tabs: Chrome's page targets, each with a stable short id and a flat session on its browser's one DevTools
// socket (cdp.ts). Every page in a window is a tab: the ones agents open (`open`), and the ones a person or a page
// opens (a new tab by hand, a link, `window.open`), found by auto-attach. New pages wait for the debugger
// (`waitForDebuggerOnStart`), so a tab's console and network are seen from its first request. A window a page
// opened is a tab of its own (a popup), with `openerId` naming the tab that opened it.
//
// Each tab keeps a ring of console entries and network requests in memory, masked before they are kept
// (bodyMask.ts), and passes each one to the logs on disk (tabLogs.ts). Request and response bodies are read from
// Chrome when asked for and masked whole before they are answered. It also follows the page's frames, its open
// dialog, and its downloads, which land in `<home>/downloads`, each moved to a folder of its own once whole.
//
// Which id is which target is saved (tabsFile.ts), so a daemon that restarts attaches to the running Chrome's
// targets with the same ids. When Chrome itself starts again, the saved tabs are opened again at their last
// addresses with their ids. When Chrome goes away, every command in flight fails and the tabs report detached
// until it is back.
//
// Each profile (profiles.ts) runs its own Chrome (profileChromes.ts); the tabs hold every one that is connected
// (`connectProfile`). Tab ids are unique across them all, so a call on a tab needs only its id.

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	bodyKind,
	type MaskedBody,
	maskBody,
	maskHeaders,
	maskText,
	maskUrl,
	type RefusedBody,
} from "../domain/bodyMask.js";
import {
	BROWSER_LIMITS,
	BrowserError,
	type ConsoleEntry,
	type ConsoleLevel,
	clip,
	consoleLevel,
	type DialogInfo,
	type DownloadSummary,
	dialogType,
	errorText,
	type FrameInfo,
	isInspectorPage,
	isOpenableUrl,
	isTargetInfo,
	mimeTypeOf,
	type NetworkEntry,
	restoredUrl,
	safeFileName,
	TAB_ID,
	type TabSummary,
	type TargetInfo,
	tabIdFrom,
} from "../domain/browser.js";
import type { Cdp, CdpParams } from "./cdp.js";
import { DEFAULT_PROFILE } from "./profiles.js";
import { downloadsDir } from "./state.js";
import type { TabLogSink } from "./tabLogs.js";
import { type SavedTab, type SavedTabs, savedProfile } from "./tabsFile.js";

export interface OpenOptions {
	/** Bring it to the front. Default false. */
	focus?: boolean;
	/** A stable id to reuse (a tab restored after a restart). Default: a new one. */
	id?: string;
	/** The profile whose Chrome it opens in; started first when it is not running. Default `default`. */
	profile?: string;
}

/** A tab's live connection, for the engines that drive a page (a later phase) and for tests. */
export interface TabHandle {
	id: string;
	profile: string;
	targetId: string;
	session: string;
	cdp: Cdp;
}

/** What other parts of the daemon hear about a tab's session. */
export interface TabHooks {
	/** A tab's session is set up: its page waits no more. */
	attached?(tab: TabHandle): void;
	/** A tab's session went away (its browser is gone, the page crashed, the session detached). */
	detached?(tab: TabHandle, reason: string): void;
	/** A tab is let go of for good, or the daemon is stopping. */
	released?(tab: TabHandle): void;
}

export interface Timers {
	set(run: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const REAL_TIMERS: Timers = {
	set(run, ms) {
		return setTimeout(run, ms);
	},
	clear(handle) {
		clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

export interface TabsOptions {
	/** The data folder: downloads are kept under it. */
	state: string;
	/** Where each tab's console, network and downloads are logged on disk (tabLogs.ts). */
	logs?: TabLogSink;
	/** Masks values that must never be kept (typed passwords), after the built-in masking. */
	redact?: (text: string) => string;
	hooks?: TabHooks;
	log?: (line: string) => void;
	/** How often the tabs are looked at for the one in front and their size (ms). Default 2 s; 0: never. */
	pollMs?: number;
	/** How long a destroyed tab's record and log are held in case the browser is quitting. Default 15 s. */
	holdMs?: number;
	/** Timers for the hold; a test gives a fake clock. */
	timers?: Timers;
	/**
	 * Starts an extra profile's Chrome that is not connected, for `open` (profileChromes.ts `ensure`); it is connected
	 * (`connectProfile`) by the time this resolves. None: such an open fails.
	 */
	start?: (profile: string) => Promise<unknown>;
	/** A tab was used: a call on it, a download of it beginning or ending. */
	used?: (tabId: string) => void;
	/** A profile's Chrome was used with no tab to name: a tab being opened, a download no tab owns. */
	profileUsed?: (profile: string) => void;
}

export interface ConsoleQuery {
	/** Entries after this sequence number. */
	since?: number;
	level?: ConsoleLevel;
	text?: string;
	limit?: number;
}

export interface NetworkQuery {
	since?: number;
	/** CDP resource type: Document, XHR, Fetch, Script... */
	type?: string;
	failed?: boolean;
	text?: string;
	/** Include the masked headers. Default false. */
	headers?: boolean;
	limit?: number;
}

export interface LogRead<T> {
	entries: Array<T>;
	/** The sequence number to pass as `since` next time. */
	next: number;
	/** Entries pushed out of the ring since the tab was attached. */
	dropped: number;
	attached: boolean;
}

export interface DownloadInfo extends DownloadSummary {
	guid: string;
}

interface RequestState {
	entry: NetworkEntry;
	/** The CDP request id the body is read by. */
	cdpId: string;
	/** CDP monotonic seconds when the hop started. */
	startTs: number;
	contentType: string;
	hasPostData: boolean;
	hop: number;
}

interface Tab {
	id: string;
	profile: string;
	targetId: string;
	session: string;
	cdp: Cdp;
	url: string;
	title: string;
	loading: boolean;
	openerId?: string;
	createdAt: number;
	dialog: DialogInfo | null;
	downloads: Array<DownloadInfo>;
	frames: Map<string, FrameInfo>;
	console: Array<ConsoleEntry>;
	network: Array<NetworkEntry>;
	/** Requests in flight or kept, by entry id. */
	requests: Map<string, RequestState>;
	/** The current hop of each CDP request id. */
	hops: Map<string, RequestState>;
	consoleSeq: number;
	networkSeq: number;
	consoleDropped: number;
	networkDropped: number;
	closing: boolean;
	/** The browser went away; the tab waits to be opened again in the next one. */
	gone: boolean;
	crashed: boolean;
	released: boolean;
	visibility: string;
	/** The address last asked for: the tab's address until the page commits one. */
	asked: string;
}

/** One profile's Chrome as the tabs hold it: its socket, and what is known of its targets. */
interface Browser {
	profile: string;
	/** Its socket; null once let go of (`disconnectProfile`). */
	cdp: Cdp | null;
	port: number | null;
	stopEvents: (() => void) | null;
	bySession: Map<string, Tab>;
	byTarget: Map<string, Tab>;
	/** Targets being made here, and the id each is to get. */
	claimed: Map<string, string>;
	/** Saved target ids, from a daemon before this one: target id to tab id. */
	records: Map<string, string>;
	/** Targets that are not tabs: inspectors made here, a fresh browser's first page. */
	skip: Set<string>;
	waiters: Map<string, Array<(tab: Tab | null) => void>>;
}

/** An `open` waits this long for the page to load before it answers anyway. */
const OPEN_LOAD_MS = 30_000;
/** A new target waits this long for the attach to make it a tab. */
const READY_MS = 15_000;
/**
 * A destroyed page's tab leaves the list at once, but its record and log are held this long: a clean quit
 * destroys every page, then saves the session, and only then closes the socket. Tabs destroyed inside the hold
 * when the browser goes away are kept, with their ids.
 */
const HOLD_MS = 15_000;

function sleep(ms: number): Promise<void> {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function record(value: unknown): CdpParams {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as CdpParams)
		: {};
}

/** A saved tab's profile field: none for the default profile, so tabs.json keeps its shape. */
function profileField(tab: { profile: string }): { profile?: string } {
	return tab.profile === DEFAULT_PROFILE ? {} : { profile: tab.profile };
}

/** The text of a console call's arguments, as the page would print them. Pure. */
export function consoleText(args: unknown): string {
	if (!Array.isArray(args)) return "";
	return args
		.map(function argText(arg: unknown) {
			const a = record(arg);
			if (a.type === "string") return str(a.value);
			if (a.value !== undefined && (typeof a.value !== "object" || a.value === null))
				return String(a.value);
			if (typeof a.unserializableValue === "string") return a.unserializableValue;
			if (typeof a.description === "string") return a.description;
			return str(a.type);
		})
		.join(" ");
}

/** The header named `name` (any case) from a header record. */
function header(headers: CdpParams, name: string): string {
	const want = name.toLowerCase();
	for (const [key, value] of Object.entries(headers))
		if (key.toLowerCase() === want) return String(value);
	return "";
}

export class Tabs {
	private readonly tabs = new Map<string, Tab>();
	/** Each profile's Chrome, once connected: profile to browser. */
	private readonly browsers = new Map<string, Browser>();
	/** Focus order, most recent last. */
	private order: Array<string> = [];
	private focusedId: string | null = null;
	private readonly listeners = new Set<() => void>();
	private nextDownload = 0;
	private disposing = false;
	/** Ids promised to targets still being made. */
	private readonly reserved = new Set<string>();
	private readonly creating = new Set<Promise<unknown>>();
	private readonly attaching = new Set<Promise<void>>();
	/** Opens in flight, by profile. */
	private readonly openings = new Map<string, number>();
	private readonly downloadsByGuid = new Map<string, DownloadInfo>();
	/** Tabs whose page was destroyed, held in case the browser is going too. */
	private readonly held = new Map<string, { tab: Tab; timer: unknown }>();
	private readonly timers: Timers;
	private readonly poll: ReturnType<typeof setInterval> | null;
	private readonly log: (line: string) => void;

	constructor(private readonly options: TabsOptions) {
		this.log = options.log ?? console.error;
		this.timers = options.timers ?? REAL_TIMERS;
		// Download folders are `<tab>-dl-<n>`; numbers go on from the last.
		try {
			for (const name of readdirSync(downloadsDir(options.state))) {
				const n = Number(/-dl-(\d+)$/.exec(name)?.[1] ?? 0);
				if (n > this.nextDownload) this.nextDownload = n;
			}
		} catch {}
		const every = options.pollMs ?? 2000;
		this.poll = every > 0 ? setInterval(() => void this.lookAround(), every) : null;
		this.poll?.unref?.();
	}

	// The browser ----------------------------------------------------------------------------------------------

	/** `connectProfile` for the default profile's Chrome. */
	connect(browser: { cdp: Cdp; port: number }, saved: SavedTabs, fresh: boolean): Promise<void> {
		return this.connectProfile(DEFAULT_PROFILE, browser, saved, fresh);
	}

	/**
	 * Takes the tabs from a profile's browser: every page in it becomes a tab of that profile. `saved` is the tab
	 * list from before; only the profile's own tabs in it count. In a browser that kept running (`fresh` false) a
	 * saved tab's target keeps its id, and a saved tab whose target is gone was closed by hand. In a browser just
	 * started, the saved tabs (or the ones the profile's last browser had when it went away) are opened again at
	 * their addresses with their ids. The other profiles' tabs are not touched.
	 */
	async connectProfile(
		profile: string,
		running: { cdp: Cdp; port: number },
		saved: SavedTabs,
		fresh: boolean,
	): Promise<void> {
		const { cdp } = running;
		const browser = this.browserOf(profile);
		browser.stopEvents?.();
		const previous = browser.cdp;
		browser.cdp = cdp;
		if (previous && previous !== cdp) previous.close();
		browser.port = running.port;
		this.disposing = false;
		browser.stopEvents = cdp.on((method, params, session) =>
			this.event(browser, cdp, method, params, session),
		);
		cdp.onClose((reason) => this.browserGone(browser, cdp, reason));

		const mine = saved.tabs.filter((tab) => savedProfile(tab) === profile);
		// The tabs of a browser that went away come back in this one. They stay listed, as gone, until each is open
		// again: an attempt that fails half way leaves them for the next.
		const gone = [...this.tabs.values()].filter((tab) => tab.gone && tab.profile === profile);
		const goneIds = new Set(gone.map((tab) => tab.id));
		const restore: Array<SavedTab> = [
			...gone.map((tab) => ({ id: tab.id, url: restoredUrl(tab.url || tab.asked) })),
			...mine.filter((tab) => !goneIds.has(tab.id) && (fresh || tab.pending)),
		];
		browser.records = new Map(
			fresh ? [] : mine.flatMap((tab) => (tab.targetId ? [[tab.targetId, tab.id] as const] : [])),
		);
		// A fresh browser's first page gives way to the saved tabs.
		const startup: Array<string> = [];
		if (fresh && restore.length > 0) {
			const { targetInfos } = await cdp.send<{ targetInfos?: Array<unknown> }>("Target.getTargets");
			for (const info of targetInfos ?? [])
				if (isTargetInfo(info) && info.type === "page") {
					startup.push(info.targetId);
					browser.skip.add(info.targetId);
				}
		}
		await cdp.send("Target.setDiscoverTargets", { discover: true });
		const incoming = join(downloadsDir(this.options.state), "incoming");
		mkdirSync(incoming, { recursive: true, mode: 0o700 });
		await cdp
			.send("Browser.setDownloadBehavior", {
				behavior: "allowAndName",
				downloadPath: incoming,
				eventsEnabled: true,
			})
			.catch((error: unknown) => this.log(`tabs: downloads: ${errorText(error)}`));
		// Every page, there now and to come, is attached; new ones wait for the debugger until set up.
		await cdp.send("Target.setAutoAttach", {
			autoAttach: true,
			waitForDebuggerOnStart: true,
			flatten: true,
			filter: [{ type: "page", exclude: false }],
		});
		await Promise.allSettled([...this.attaching]);

		if (restore.length > 0) {
			await Promise.all(
				restore
					.filter((tab) => !this.tabs.has(tab.id) || this.tabs.get(tab.id)?.gone)
					.map((tab) =>
						this.open(tab.url, { id: tab.id, profile }).catch((error: unknown) =>
							this.log(`tabs: could not reopen ${tab.id}: ${errorText(error)}`),
						),
					),
			);
			for (const targetId of startup)
				await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
		}
		if (!fresh) {
			// Saved tabs whose page is gone were closed by hand while the daemon was away.
			for (const tab of mine)
				if (!this.tabs.has(tab.id) && !tab.pending) this.options.logs?.closed(tab.id);
		}
		browser.records.clear();
		const focus = saved.focused ?? restore.at(-1)?.id;
		if (focus && this.tabs.get(focus)?.profile === profile) {
			// A browser that kept running keeps the tab a person may have brought to the front since.
			if (fresh) this.focus(focus);
			else {
				this.focusedId = focus;
				this.order = [...this.order.filter((x) => x !== focus), focus];
			}
		}
		this.changed();
	}

	/**
	 * Lets go of a profile's browser: its tabs report detached (gone) and come back when it is connected again.
	 * `clear`: its tabs are closed for good instead, as for a profile deleted. The socket is not closed here: its
	 * owner (profileChromes.ts) closes it.
	 */
	disconnectProfile(profile: string, options: { clear?: boolean } = {}): void {
		const browser = this.browsers.get(profile);
		if (browser) {
			if (browser.cdp && browser.stopEvents)
				this.browserGone(
					browser,
					browser.cdp,
					browser.cdp.open ? "Chrome was let go of" : "Chrome went away",
				);
			browser.stopEvents?.();
			browser.stopEvents = null;
			browser.cdp = null;
			browser.port = null;
		}
		if (!options.clear) return;
		for (const [id, { tab, timer }] of [...this.held])
			if (tab.profile === profile) {
				this.timers.clear(timer);
				this.held.delete(id);
				this.options.logs?.closed(id);
			}
		for (const tab of [...this.tabs.values()])
			if (tab.profile === profile) this.forget(tab, { closed: true });
		this.browsers.delete(profile);
		this.changed();
	}

	/** The debugging port of a profile's browser, while there is one. */
	debuggingPort(profile: string = DEFAULT_PROFILE): number | null {
		const browser = this.browsers.get(profile);
		return browser?.cdp?.open ? browser.port : null;
	}

	/** The default profile's browser is there. */
	get connected(): boolean {
		return this.browserCdp() !== null;
	}

	profileConnected(profile: string): boolean {
		return this.browserCdp(profile) !== null;
	}

	/** A profile's browser's own connection, while there is one. */
	browserCdp(profile: string = DEFAULT_PROFILE): Cdp | null {
		const cdp = this.browsers.get(profile)?.cdp;
		return cdp?.open ? cdp : null;
	}

	/** Every profile's browser that is there, with its debugging port. */
	connectedBrowsers(): Array<{ profile: string; cdp: Cdp; port: number }> {
		const out: Array<{ profile: string; cdp: Cdp; port: number }> = [];
		for (const { profile, cdp, port } of this.browsers.values())
			if (cdp?.open && port !== null) out.push({ profile, cdp, port });
		return out;
	}

	// Reading -------------------------------------------------------------------------------------------------

	/** The tabs, every profile's or one profile's. */
	list(profile?: string): Array<TabSummary> {
		return [...this.tabs.values()]
			.filter((tab) => !tab.closing && (profile === undefined || tab.profile === profile))
			.map((tab) => this.summary(tab));
	}

	/** One tab's summary. Throws `tab-not-found`. */
	get(id: string): TabSummary {
		return this.summary(this.must(id));
	}

	/** The tabs with the targets they are on, for the tab list file. */
	known(): Array<SavedTab> {
		const listed = this.list().map((summary) => {
			const tab = this.must(summary.id);
			return {
				id: tab.id,
				url: tab.url || tab.asked,
				...profileField(tab),
				...(tab.gone ? {} : { targetId: tab.targetId }),
			};
		});
		// Held tabs stay in the file until their hold is over: the browser may be quitting.
		const held = [...this.held.values()].map(({ tab }) => ({
			id: tab.id,
			url: tab.url || tab.asked,
			...profileField(tab),
		}));
		return [...listed, ...held];
	}

	/** What tabs.json keeps (tabsFile.ts `TabsSaver`). */
	saved(): SavedTabs {
		return { tabs: this.known(), focused: this.focusedId };
	}

	/** The profile whose Chrome a tab is in. Throws `tab-not-found`. */
	profileOf(id: string): string {
		return this.must(id).profile;
	}

	focused(): string | null {
		return this.focusedId;
	}

	/** The tab in front, or the last one focused that is still attached; null: none. */
	frontTab(): string | null {
		if (this.focusedId && this.tabs.get(this.focusedId)?.gone === false) return this.focusedId;
		for (const id of [...this.order].reverse()) if (this.tabs.get(id)?.gone === false) return id;
		for (const tab of this.tabs.values()) if (!tab.gone && !tab.closing) return tab.id;
		return null;
	}

	/** The tab's live connection. Throws `tab-not-found`, or `detached` while its browser is gone. */
	handle(id: string): TabHandle {
		const tab = this.attachedTab(id);
		return {
			id: tab.id,
			profile: tab.profile,
			targetId: tab.targetId,
			session: tab.session,
			cdp: tab.cdp,
		};
	}

	/** The tabs a tab's page opened (its popups), newest last. */
	popups(id: string): Array<TabSummary> {
		const tab = this.must(id);
		return this.list().filter((t) => t.openerId === tab.id);
	}

	/** The tab's frames: the main frame first. */
	frames(id: string): Array<FrameInfo> {
		const tab = this.must(id);
		const main = tab.frames.get(tab.targetId);
		const rest = [...tab.frames.values()].filter((f) => f.id !== tab.targetId);
		return main ? [{ ...main }, ...rest.map((f) => ({ ...f }))] : rest.map((f) => ({ ...f }));
	}

	/** The dialog open on the tab's page, if any. */
	dialog(id: string): DialogInfo | null {
		const dialog = this.must(id).dialog;
		return dialog ? { ...dialog } : null;
	}

	/** Answers the dialog open on the tab's page: accept or dismiss, with the text for a prompt. */
	async answerDialog(id: string, accept: boolean, promptText?: string): Promise<void> {
		const tab = this.attachedTab(id);
		this.options.used?.(id);
		if (!tab.dialog) throw new BrowserError("invalid", `tab ${id} has no dialog open`);
		await tab.cdp.send(
			"Page.handleJavaScriptDialog",
			{ accept, ...(promptText !== undefined ? { promptText } : {}) },
			tab.session,
		);
		tab.dialog = null;
		this.changed();
	}

	/** The tab's console entries after `since`, filtered, oldest first. */
	consoleEntries(id: string, query: ConsoleQuery = {}): LogRead<ConsoleEntry> {
		const tab = this.must(id);
		const limit = Math.min(query.limit ?? BROWSER_LIMITS.listDefault, BROWSER_LIMITS.listMax);
		const text = query.text?.toLowerCase();
		const matched = tab.console.filter(
			(e) =>
				e.seq > (query.since ?? 0) &&
				(query.level === undefined || e.level === query.level) &&
				(text === undefined || e.text.toLowerCase().includes(text)),
		);
		const entries = matched.slice(-limit).map((e) => ({ ...e }));
		return {
			entries,
			next: tab.consoleSeq,
			dropped: tab.consoleDropped,
			attached: !tab.gone,
		};
	}

	/** The tab's network requests after `since`, filtered, oldest first. */
	networkEntries(id: string, query: NetworkQuery = {}): LogRead<NetworkEntry> {
		const tab = this.must(id);
		const limit = Math.min(query.limit ?? BROWSER_LIMITS.listDefault, BROWSER_LIMITS.listMax);
		const text = query.text?.toLowerCase();
		const matched = tab.network.filter(
			(e) =>
				e.seq > (query.since ?? 0) &&
				(query.type === undefined || e.type.toLowerCase() === query.type.toLowerCase()) &&
				(query.failed === undefined || (e.failed ?? false) === query.failed) &&
				(text === undefined || e.url.toLowerCase().includes(text)),
		);
		const entries = matched.slice(-limit).map((e) => {
			if (query.headers) return { ...e };
			const { requestHeaders: _req, responseHeaders: _res, ...rest } = e;
			return rest;
		});
		return {
			entries,
			next: tab.networkSeq,
			dropped: tab.networkDropped,
			attached: !tab.gone,
		};
	}

	/**
	 * A request's response body, read from Chrome and masked whole (bodyMask.ts), cut to `max` bytes. Refused, with
	 * why, for images, media, scripts, styles, HTML and XML, and JSON that does not parse.
	 */
	async responseBody(
		id: string,
		requestId: string,
		max: number = BROWSER_LIMITS.bodyBytes,
	): Promise<MaskedBody | RefusedBody> {
		const tab = this.attachedTab(id);
		const request = tab.requests.get(requestId);
		if (!request) throw new BrowserError("invalid", `tab ${id} has no request ${requestId}`);
		if (!request.entry.finished || request.entry.failed)
			return { refused: "the response has no body (still loading, failed or redirected)" };
		if (request.entry.redirectedTo !== undefined) return { refused: "a redirect has no body" };
		const kind = bodyKind(request.entry.mimeType ?? "");
		if (!kind)
			return { refused: `${request.entry.mimeType || "this"} response bodies are not kept` };
		const answer = await tab.cdp
			.send<{ body?: unknown; base64Encoded?: unknown }>(
				"Network.getResponseBody",
				{ requestId: request.cdpId },
				tab.session,
			)
			.catch((error: unknown) => {
				throw new BrowserError("failed", `the body is no longer in Chrome: ${errorText(error)}`);
			});
		const raw =
			answer.base64Encoded === true
				? Buffer.from(str(answer.body), "base64").toString("utf8")
				: str(answer.body);
		return this.redactBody(maskBody(raw, kind, max));
	}

	/** A request's body (a POST's form or JSON), read from Chrome and masked whole. */
	async requestBody(
		id: string,
		requestId: string,
		max: number = BROWSER_LIMITS.bodyBytes,
	): Promise<MaskedBody | RefusedBody> {
		const tab = this.attachedTab(id);
		const request = tab.requests.get(requestId);
		if (!request) throw new BrowserError("invalid", `tab ${id} has no request ${requestId}`);
		if (!request.hasPostData) return { refused: "the request has no body" };
		const kind = bodyKind(request.contentType);
		if (!kind) return { refused: `${request.contentType || "this"} request bodies are not kept` };
		const answer = await tab.cdp
			.send<{ postData?: unknown }>(
				"Network.getRequestPostData",
				{ requestId: request.cdpId },
				tab.session,
			)
			.catch((error: unknown) => {
				throw new BrowserError("failed", `the body is no longer in Chrome: ${errorText(error)}`);
			});
		return this.redactBody(maskBody(str(answer.postData), kind, max));
	}

	/** Whether a download runs in the profile's Chrome now, whether a tab owns it or not. */
	downloading(profile: string): boolean {
		for (const d of this.downloadsByGuid.values())
			if (d.profile === profile && d.state === "running") return true;
		return false;
	}

	/** Every tab's downloads that are in memory, or one tab's, newest first. */
	downloads(tabId?: string): Array<DownloadSummary> {
		const out: Array<DownloadSummary> = [];
		for (const tab of this.tabs.values()) {
			if (tabId !== undefined && tab.id !== tabId) continue;
			for (const { guid: _guid, ...d } of tab.downloads) out.push({ ...d });
		}
		return out.sort((a, b) => b.startedAt - a.startedAt);
	}

	/** Cancels a running download of a tab. */
	async cancelDownload(id: string, downloadId: string): Promise<void> {
		const tab = this.attachedTab(id);
		const found = tab.downloads.find((d) => d.id === downloadId);
		if (!found) throw new BrowserError("invalid", `tab ${id} has no download ${downloadId}`);
		if (found.state !== "running") return;
		await tab.cdp.send("Browser.cancelDownload", { guid: found.guid });
	}

	/** Each tab's page target id: target id to tab id. Every profile's, or one profile's. */
	targetIds(profile?: string): Map<string, string> {
		const out = new Map<string, string>();
		for (const tab of this.tabs.values())
			if (!tab.closing && !tab.gone && (profile === undefined || tab.profile === profile))
				out.set(tab.targetId, tab.id);
		return out;
	}

	/** Evaluates an expression in the tab's page and answers its value (by value). */
	async evaluate(id: string, expression: string, timeoutMs = 5000): Promise<unknown> {
		const tab = this.attachedTab(id);
		const answer = await tab.cdp.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
			"Runtime.evaluate",
			{ expression, returnByValue: true, awaitPromise: true },
			tab.session,
			timeoutMs,
		);
		if (answer.exceptionDetails !== undefined) {
			const details = record(answer.exceptionDetails);
			const exception = record(details.exception);
			throw new BrowserError(
				"failed",
				str(exception.description) || str(details.text) || "the expression threw",
			);
		}
		return answer.result?.value;
	}

	/** Called whenever a tab opens, closes, loads, retitles or changes focus. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	// Changing -------------------------------------------------------------------------------------------------

	/**
	 * A new tab at `url` (http, https or about:blank), in the profile's Chrome (default: the default profile's). An
	 * extra profile whose Chrome is not connected is started first (`TabsOptions.start`). Answers once the page has
	 * loaded, or after 30 s.
	 */
	async open(url: string, options: OpenOptions = {}): Promise<TabSummary> {
		const profile = options.profile ?? DEFAULT_PROFILE;
		this.options.profileUsed?.(profile);
		this.openings.set(profile, (this.openings.get(profile) ?? 0) + 1);
		try {
			return await this.openNow(url, options);
		} finally {
			const left = (this.openings.get(profile) ?? 1) - 1;
			if (left > 0) this.openings.set(profile, left);
			else this.openings.delete(profile);
			this.options.profileUsed?.(profile);
		}
	}

	/** A tab is being opened in the profile now. */
	opening(profile: string): boolean {
		return (this.openings.get(profile) ?? 0) > 0;
	}

	private async openNow(url: string, options: OpenOptions): Promise<TabSummary> {
		if (!isOpenableUrl(url))
			throw new BrowserError("invalid", "a tab opens an http(s) address or about:blank");
		const profile = options.profile ?? DEFAULT_PROFILE;
		if (profile !== DEFAULT_PROFILE && !this.profileConnected(profile) && this.options.start)
			await this.options.start(profile);
		const before = options.id === undefined ? undefined : this.tabs.get(options.id);
		if (
			options.id !== undefined &&
			(!TAB_ID.test(options.id) ||
				(before && (!before.gone || before.profile !== profile)) ||
				this.held.has(options.id) ||
				this.reserved.has(options.id))
		)
			throw new BrowserError("invalid", "a tab id is 1 to 16 of a-z and 0-9, and not in use");
		const browser = this.browserOf(profile);
		const cdp = this.live(browser);
		const id = options.id ?? this.freshId();
		this.reserved.add(id);
		try {
			const created = cdp
				.send<{ targetId: string }>("Target.createTarget", {
					url: "about:blank",
					background: !options.focus,
				})
				.then((answer) => {
					browser.claimed.set(answer.targetId, id);
					return answer;
				});
			this.creating.add(created);
			let targetId: string;
			try {
				targetId = (await created).targetId;
			} finally {
				this.creating.delete(created);
			}
			const tab = await this.whenReady(browser, targetId);
			browser.claimed.delete(targetId);
			if (!tab) throw new BrowserError("failed", "the new tab did not attach");
			if (options.focus) this.focus(tab.id);
			if (url !== "about:blank") await this.load(tab.id, url);
			return this.summary(tab);
		} finally {
			this.reserved.delete(id);
		}
	}

	/** Loads `url` in the tab. Answers once it loaded, failed, or after 30 s. */
	async load(id: string, url: string): Promise<void> {
		if (!isOpenableUrl(url))
			throw new BrowserError("invalid", "a tab loads an http(s) address or about:blank");
		const tab = this.attachedTab(id);
		tab.asked = url;
		const loaded = new Promise<void>((resolve) => {
			let finished = false;
			const timer = setTimeout(done, OPEN_LOAD_MS);
			const stop = tab.cdp.on((method, params, session) => {
				if (method === "Target.targetDestroyed" && params.targetId === tab.targetId) return done();
				if (session !== tab.session) return;
				if (
					method === "Page.loadEventFired" ||
					(method === "Page.frameStoppedLoading" && params.frameId === tab.targetId)
				)
					done();
			});
			const stopClose = tab.cdp.onClose(done);
			function done(): void {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				stop();
				stopClose();
				resolve();
			}
		});
		const answer = await tab.cdp
			.send<{ errorText?: string }>("Page.navigate", { url }, tab.session, OPEN_LOAD_MS)
			.catch((error: unknown) => ({ errorText: errorText(error) }));
		// ERR_ABORTED is the page navigating on its own (a redirect, a download), not a failure.
		if (answer.errorText && !answer.errorText.includes("ERR_ABORTED")) {
			this.log(`tabs: ${id}: could not load ${maskUrl(url)}: ${answer.errorText}`);
			return;
		}
		await loaded;
		await this.readInfo(tab);
	}

	close(id: string): void {
		const tab = this.must(id);
		if (!tab.gone)
			void tab.cdp.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
		this.forget(tab, { closed: true });
	}

	/** Brings the tab to the front of its window (window.ts `focusTab` also raises the window itself). */
	focus(id: string): void {
		const tab = this.must(id);
		this.focusedId = tab.id;
		this.order = [...this.order.filter((x) => x !== tab.id), tab.id];
		if (!tab.gone)
			void tab.cdp.send("Target.activateTarget", { targetId: tab.targetId }).catch(() => {});
		this.changed();
	}

	/**
	 * Brings the registry in line with what Chrome has now: a page target no tab is on is attached (it becomes a
	 * tab), and a tab whose target is gone is dropped. Answers what changed.
	 */
	async reconcile(profile?: string): Promise<{ adopted: Array<string>; dropped: Array<string> }> {
		const adopted: Array<string> = [];
		const dropped: Array<string> = [];
		for (const browser of [...this.browsers.values()]) {
			if (profile !== undefined && browser.profile !== profile) continue;
			const cdp = browser.cdp;
			if (!cdp?.open) continue;
			const answer = await cdp
				.send<{ targetInfos?: Array<unknown> }>("Target.getTargets")
				.catch(() => null);
			if (!answer) continue;
			const pages = (answer.targetInfos ?? []).filter(
				(info): info is TargetInfo => isTargetInfo(info) && info.type === "page",
			);
			const live = new Set(pages.map((info) => info.targetId));
			for (const tab of [...browser.byTarget.values()])
				if (!live.has(tab.targetId) && !tab.closing && !tab.gone) {
					dropped.push(tab.id);
					this.forget(tab, { closed: true });
				}
			for (const info of pages) {
				if (
					browser.byTarget.has(info.targetId) ||
					browser.skip.has(info.targetId) ||
					isInspectorPage(info.url, browser.port)
				)
					continue;
				const attached = await cdp
					.send<{ sessionId?: string }>("Target.attachToTarget", {
						targetId: info.targetId,
						flatten: true,
					})
					.catch(() => null);
				// Chrome says `attachedToTarget` for it too: that event makes it a tab.
				if (!attached?.sessionId) continue;
				const tab = await this.whenReady(browser, info.targetId);
				if (tab) adopted.push(tab.id);
			}
		}
		if (adopted.length > 0 || dropped.length > 0) this.changed();
		return { adopted, dropped };
	}

	/**
	 * The daemon is stopping: let go of every tab without closing it. Chrome keeps the pages; the next daemon
	 * attaches to them.
	 */
	dispose(): void {
		this.disposing = true;
		if (this.poll) clearInterval(this.poll);
		for (const { timer } of this.held.values()) this.timers.clear(timer);
		this.held.clear();
		for (const browser of this.browsers.values()) {
			browser.stopEvents?.();
			browser.stopEvents = null;
		}
		for (const tab of [...this.tabs.values()]) this.release(tab);
	}

	// Inside ----------------------------------------------------------------------------------------------------

	private browserOf(profile: string): Browser {
		let browser = this.browsers.get(profile);
		if (!browser) {
			browser = {
				profile,
				cdp: null,
				port: null,
				stopEvents: null,
				bySession: new Map(),
				byTarget: new Map(),
				claimed: new Map(),
				records: new Map(),
				skip: new Set(),
				waiters: new Map(),
			};
			this.browsers.set(profile, browser);
		}
		return browser;
	}

	private live(browser: Browser): Cdp {
		if (!browser.cdp?.open)
			throw new BrowserError(
				"detached",
				browser.profile === DEFAULT_PROFILE
					? "Chrome is not running"
					: `Chrome for profile ${browser.profile} is not running`,
			);
		return browser.cdp;
	}

	private freshId(): string {
		const taken = new Set<string>();
		for (const browser of this.browsers.values())
			for (const id of [...browser.claimed.values(), ...browser.records.values()]) taken.add(id);
		for (;;) {
			const id = tabIdFrom(randomBytes(6));
			if (!this.tabs.has(id) && !this.held.has(id) && !this.reserved.has(id) && !taken.has(id))
				return id;
		}
	}

	private must(id: string): Tab {
		const tab = this.tabs.get(id);
		if (!tab || tab.closing) throw new BrowserError("tab-not-found", `no tab ${id}`);
		return tab;
	}

	private attachedTab(id: string): Tab {
		const tab = this.must(id);
		if (tab.gone || !tab.cdp.open)
			throw new BrowserError("detached", `tab ${id}'s browser is not running`);
		return tab;
	}

	private summary(tab: Tab): TabSummary {
		return {
			id: tab.id,
			profile: tab.profile,
			url: maskUrl(tab.url || tab.asked),
			title: tab.title,
			loading: tab.loading,
			focused: tab.id === this.focusedId,
			attached: !tab.gone,
			...(tab.openerId ? { openerId: tab.openerId } : {}),
			...(tab.dialog ? { dialog: { ...tab.dialog } } : {}),
		};
	}

	private changed(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch (error) {
				this.log(`tabs: listener: ${errorText(error)}`);
			}
		}
	}

	private redact(text: string): string {
		return this.options.redact ? this.options.redact(text) : text;
	}

	private redactBody(body: MaskedBody | RefusedBody): MaskedBody | RefusedBody {
		return "refused" in body ? body : { ...body, text: this.redact(body.text) };
	}

	/** The tab on `targetId` once it is set up; null when it does not come. */
	private whenReady(browser: Browser, targetId: string): Promise<Tab | null> {
		const tab = browser.byTarget.get(targetId);
		if (tab) return Promise.resolve(tab);
		return new Promise((resolve) => {
			const list = browser.waiters.get(targetId) ?? [];
			const timer = setTimeout(() => answer(null), READY_MS);
			function answer(found: Tab | null): void {
				clearTimeout(timer);
				resolve(found);
			}
			list.push(answer);
			browser.waiters.set(targetId, list);
		});
	}

	private ready(browser: Browser, targetId: string, tab: Tab | null): void {
		const list = browser.waiters.get(targetId);
		browser.waiters.delete(targetId);
		for (const answer of list ?? []) answer(tab);
	}

	/** A page was attached: it becomes a tab, or is let go when it is not one. */
	private attached(browser: Browser, cdp: Cdp, session: string, info: TargetInfo): void {
		if (
			info.type !== "page" ||
			browser.skip.has(info.targetId) ||
			isInspectorPage(info.url, browser.port)
		) {
			void cdp
				.send("Runtime.runIfWaitingForDebugger", {}, session)
				.catch(() => {})
				.then(() => cdp.send("Target.detachFromTarget", { sessionId: session }))
				.catch(() => {});
			return;
		}
		const work = this.adopt(browser, cdp, session, info).finally(() => this.attaching.delete(work));
		this.attaching.add(work);
	}

	private async adopt(
		browser: Browser,
		cdp: Cdp,
		session: string,
		info: TargetInfo,
	): Promise<void> {
		let tab: Tab | null = null;
		try {
			// A target this daemon is making may say so only once `createTarget` answers.
			if (!browser.claimed.has(info.targetId) && this.creating.size > 0)
				await Promise.race([Promise.allSettled([...this.creating]), sleep(5000)]);
			if (cdp !== browser.cdp || browser.byTarget.has(info.targetId)) return;
			if (browser.skip.has(info.targetId)) {
				await cdp.send("Runtime.runIfWaitingForDebugger", {}, session).catch(() => {});
				await cdp.send("Target.detachFromTarget", { sessionId: session }).catch(() => {});
				return;
			}
			const wanted = browser.claimed.get(info.targetId) ?? browser.records.get(info.targetId);
			const before = wanted ? this.tabs.get(wanted) : undefined;
			// A gone tab, opened again in this browser, gives way to its new self.
			if (before?.gone) this.forget(before, { closed: false });
			const id =
				wanted && !this.tabs.has(wanted) && !this.held.has(wanted) ? wanted : this.freshId();
			const opener = info.openerId ? browser.byTarget.get(info.openerId) : undefined;
			tab = this.create(browser, cdp, session, info, id, opener?.id);
			await this.setUp(tab);
		} catch (error) {
			this.log(`tabs: attach ${info.targetId}: ${errorText(error)}`);
		} finally {
			await cdp.send("Runtime.runIfWaitingForDebugger", {}, session).catch(() => {});
			// A second attach of a target already a tab answers with that tab, never with none.
			this.ready(browser, info.targetId, tab ?? browser.byTarget.get(info.targetId) ?? null);
		}
		if (tab) {
			this.options.hooks?.attached?.(this.handleOf(tab));
			await this.refresh(tab);
			this.changed();
		}
	}

	private handleOf(tab: Tab): TabHandle {
		return {
			id: tab.id,
			profile: tab.profile,
			targetId: tab.targetId,
			session: tab.session,
			cdp: tab.cdp,
		};
	}

	/** A tab on the target attached as `session`. */
	private create(
		browser: Browser,
		cdp: Cdp,
		session: string,
		info: TargetInfo,
		id: string,
		openerId?: string,
	): Tab {
		const tab: Tab = {
			id,
			profile: browser.profile,
			targetId: info.targetId,
			session,
			cdp,
			url: info.url === "about:blank" ? "" : info.url,
			title: info.title,
			loading: false,
			...(openerId ? { openerId } : {}),
			createdAt: Date.now(),
			dialog: null,
			downloads: [],
			frames: new Map(),
			console: [],
			network: [],
			requests: new Map(),
			hops: new Map(),
			consoleSeq: 0,
			networkSeq: 0,
			consoleDropped: 0,
			networkDropped: 0,
			closing: false,
			gone: false,
			crashed: false,
			released: false,
			visibility: "unknown",
			asked: info.url,
		};
		this.tabs.set(id, tab);
		browser.bySession.set(session, tab);
		browser.byTarget.set(info.targetId, tab);
		this.options.logs?.opened(id);
		return tab;
	}

	/** Turns on the events the tab is followed by, and reads its frames. */
	private async setUp(tab: Tab): Promise<void> {
		const send = (method: string, params: object = {}) =>
			tab.cdp.send(method, params, tab.session).catch((error: unknown) => {
				this.log(`tabs: ${tab.id}: ${method}: ${errorText(error)}`);
				return null;
			});
		await Promise.all([
			send("Page.enable"),
			send("Runtime.enable"),
			send("Log.enable"),
			send("Network.enable", {
				maxTotalBufferSize: 32 * 1024 * 1024,
				maxResourceBufferSize: 16 * 1024 * 1024,
			}),
			// Every tab counts as focused, as the tab in front would: typing reaches it, timers run.
			send("Emulation.setFocusEmulationEnabled", { enabled: true }),
		]);
		const tree = await send("Page.getFrameTree");
		if (tree) this.readFrameTree(tab, record(tree).frameTree);
	}

	private readFrameTree(tab: Tab, node: unknown): void {
		const { frame, childFrames } = record(node);
		const f = record(frame);
		if (typeof f.id === "string") this.frameSeen(tab, f);
		if (Array.isArray(childFrames)) for (const child of childFrames) this.readFrameTree(tab, child);
	}

	private frameSeen(tab: Tab, f: CdpParams): void {
		const id = str(f.id);
		if (!id) return;
		const parentId = str(f.parentId);
		const name = str(f.name);
		tab.frames.set(id, {
			id,
			...(parentId ? { parentId } : {}),
			url: maskUrl(str(f.url)),
			...(name ? { name } : {}),
		});
		if (tab.frames.size > 500) {
			const first = tab.frames.keys().next().value;
			if (first !== undefined && first !== tab.targetId) tab.frames.delete(first);
		}
	}

	/** The tab's address and title now, from Chrome, ahead of its next `targetInfoChanged`. */
	private async readInfo(tab: Tab): Promise<void> {
		const info = await tab.cdp
			.send<{ targetInfo?: unknown }>("Target.getTargetInfo", { targetId: tab.targetId })
			.catch(() => null);
		if (!isTargetInfo(info?.targetInfo) || tab.closing) return;
		this.infoChanged(tab, info.targetInfo);
	}

	private infoChanged(tab: Tab, info: TargetInfo): void {
		const url = info.url === "about:blank" && !tab.url ? "" : info.url;
		if (tab.url === url && tab.title === info.title) return;
		tab.url = url;
		tab.title = info.title;
		this.changed();
	}

	/** Reads whether the page is shown (a tab a person brought to the front). */
	private async refresh(tab: Tab): Promise<void> {
		if (tab.gone || tab.closing) return;
		await this.readInfo(tab);
		if (tab.dialog) return;
		const answer = await tab.cdp
			.send<{ result?: { value?: unknown } }>(
				"Runtime.evaluate",
				{ expression: "document.visibilityState", returnByValue: true },
				tab.session,
				1500,
			)
			.catch(() => null);
		const v = answer?.result?.value;
		if (typeof v !== "string") return;
		const was = tab.visibility;
		tab.visibility = v;
		if (was === "hidden" && v === "visible" && this.focusedId !== tab.id) {
			this.focusedId = tab.id;
			this.order = [...this.order.filter((x) => x !== tab.id), tab.id];
			this.changed();
		}
	}

	private async lookAround(): Promise<void> {
		if (this.disposing) return;
		await Promise.all([...this.tabs.values()].map((tab) => this.refresh(tab)));
	}

	/**
	 * The tab's page was destroyed: closed by a person or by its page, or the browser is quitting. It leaves the
	 * list at once; its record and log are held for `holdMs`. If the browser goes away inside the hold, the tab is
	 * kept as gone and comes back in the next browser; after it, the tab is closed for good.
	 */
	private pageDestroyed(tab: Tab): void {
		if (tab.closing || tab.gone) return;
		this.forget(tab, { closed: false });
		const timer = this.timers.set(() => {
			const entry = this.held.get(tab.id);
			if (entry?.tab !== tab) return;
			this.held.delete(tab.id);
			this.options.logs?.closed(tab.id);
			this.changed();
		}, this.options.holdMs ?? HOLD_MS);
		this.held.set(tab.id, { tab, timer });
		this.changed();
	}

	private release(tab: Tab): void {
		if (tab.released) return;
		tab.released = true;
		this.options.hooks?.released?.(this.handleOf(tab));
	}

	/** The tab leaves the list: closed here, by hand, or by its page, or opened again in a new browser. */
	private forget(tab: Tab, how: { closed: boolean }): void {
		if (tab.closing) return;
		tab.closing = true;
		this.release(tab);
		this.tabs.delete(tab.id);
		const browser = this.browsers.get(tab.profile);
		if (browser?.bySession.get(tab.session) === tab) browser.bySession.delete(tab.session);
		if (browser?.byTarget.get(tab.targetId) === tab) browser.byTarget.delete(tab.targetId);
		if (how.closed) this.options.logs?.closed(tab.id);
		this.order = this.order.filter((x) => x !== tab.id);
		if (this.focusedId === tab.id) this.focusedId = this.order.at(-1) ?? null;
		this.changed();
	}

	/** A profile's browser went away: its tabs report detached until its next browser. */
	private browserGone(browser: Browser, cdp: Cdp, reason: string): void {
		if (cdp !== browser.cdp) return;
		browser.stopEvents?.();
		browser.stopEvents = null;
		if (this.disposing) return;
		const { profile } = browser;
		this.log(
			profile === DEFAULT_PROFILE ? `tabs: ${reason}` : `tabs: profile ${profile}: ${reason}`,
		);
		// Pages destroyed inside the hold went with the browser (a clean quit): those tabs are kept, as gone.
		for (const [id, { tab, timer }] of [...this.held]) {
			if (tab.profile !== profile) continue;
			this.timers.clear(timer);
			this.held.delete(id);
			tab.closing = false;
			tab.released = false;
			this.tabs.set(tab.id, tab);
		}
		for (const tab of this.tabs.values()) {
			if (tab.profile !== profile) continue;
			tab.gone = true;
			tab.loading = false;
			tab.dialog = null;
			for (const d of tab.downloads) if (d.state === "running") d.state = "failed";
			this.options.hooks?.detached?.(this.handleOf(tab), reason);
		}
		for (const [guid, d] of [...this.downloadsByGuid])
			if (d.profile === profile) {
				if (d.state === "running") d.state = "failed";
				this.downloadsByGuid.delete(guid);
			}
		browser.bySession.clear();
		browser.byTarget.clear();
		// Pages made but not attached yet never will be: their opens fail now, not after READY_MS.
		for (const targetId of [...browser.waiters.keys()]) this.ready(browser, targetId, null);
		this.changed();
	}

	private event(browser: Browser, cdp: Cdp, method: string, p: CdpParams, session?: string): void {
		if (cdp !== browser.cdp) return;
		if (session === undefined) {
			this.browserEvent(browser, cdp, method, p);
			return;
		}
		const tab = browser.bySession.get(session);
		if (!tab) return;
		switch (method) {
			case "Page.frameStartedLoading":
			case "Page.frameStoppedLoading": {
				if (p.frameId !== tab.targetId) return;
				const loading = method === "Page.frameStartedLoading";
				if (tab.loading === loading) return;
				tab.loading = loading;
				if (!loading) void this.refresh(tab);
				this.changed();
				return;
			}
			case "Page.frameAttached": {
				const id = str(p.frameId);
				if (id && !tab.frames.has(id))
					this.frameSeen(tab, { id, parentId: str(p.parentFrameId), url: "" });
				return;
			}
			case "Page.frameNavigated": {
				const frame = record(p.frame);
				this.frameSeen(tab, frame);
				if (!str(frame.parentId) && tab.crashed) tab.crashed = false;
				return;
			}
			case "Page.frameDetached":
				tab.frames.delete(str(p.frameId));
				return;
			case "Page.javascriptDialogOpening": {
				const defaultPrompt = str(p.defaultPrompt);
				tab.dialog = {
					type: dialogType(p.type),
					message: clip(this.redact(maskText(str(p.message)))),
					...(defaultPrompt ? { defaultPrompt: clip(defaultPrompt, 500) } : {}),
					openedAt: Date.now(),
				};
				this.changed();
				return;
			}
			case "Page.javascriptDialogClosed":
				tab.dialog = null;
				this.changed();
				return;
			case "Runtime.consoleAPICalled": {
				const frame = record((record(p.stackTrace).callFrames as Array<unknown> | undefined)?.[0]);
				this.consoleEntry(tab, {
					level: consoleLevel(p.type),
					source: "console",
					text: consoleText(p.args),
					url: str(frame.url),
					line: num(frame.lineNumber),
					column: num(frame.columnNumber),
				});
				return;
			}
			case "Runtime.exceptionThrown": {
				const details = record(p.exceptionDetails);
				const exception = record(details.exception);
				this.consoleEntry(tab, {
					level: "error",
					source: "exception",
					text: str(exception.description) || str(details.text) || "uncaught exception",
					url: str(details.url),
					line: num(details.lineNumber),
					column: num(details.columnNumber),
				});
				return;
			}
			case "Log.entryAdded": {
				const entry = record(p.entry);
				this.consoleEntry(tab, {
					level: consoleLevel(entry.level),
					source: "browser",
					text: str(entry.text),
					url: str(entry.url),
					line: num(entry.lineNumber),
				});
				return;
			}
			case "Network.requestWillBeSent":
				this.requestStarted(tab, p);
				return;
			case "Network.responseReceived":
				this.responseReceived(tab, p);
				return;
			case "Network.loadingFinished":
				this.requestEnded(tab, p, false);
				return;
			case "Network.loadingFailed":
				this.requestEnded(tab, p, true);
				return;
		}
	}

	private consoleEntry(
		tab: Tab,
		raw: {
			level: ConsoleLevel;
			source: ConsoleEntry["source"];
			text: string;
			url?: string;
			line?: number | undefined;
			column?: number | undefined;
		},
	): void {
		const entry: ConsoleEntry = {
			seq: ++tab.consoleSeq,
			at: Date.now(),
			level: raw.level,
			source: raw.source,
			text: clip(this.redact(maskText(raw.text))),
			...(raw.url ? { url: clip(maskUrl(raw.url)) } : {}),
			...(raw.line !== undefined ? { line: raw.line } : {}),
			...(raw.column !== undefined ? { column: raw.column } : {}),
		};
		tab.console.push(entry);
		if (tab.console.length > BROWSER_LIMITS.ring) {
			tab.console.shift();
			tab.consoleDropped++;
		}
		this.options.logs?.console(tab.id, entry);
	}

	private pushNetwork(tab: Tab, state: RequestState): void {
		tab.network.push(state.entry);
		tab.requests.set(state.entry.id, state);
		if (tab.network.length > BROWSER_LIMITS.ring) {
			const out = tab.network.shift();
			if (out) {
				tab.requests.delete(out.id);
				const current = tab.hops.get(out.id);
				if (current?.entry === out) tab.hops.delete(out.id);
			}
			tab.networkDropped++;
		}
	}

	/** Logs a finished request to the tab's log, without its headers (the log keeps no headers or bodies). */
	private settle(tab: Tab, state: RequestState): void {
		const { requestHeaders: _request, responseHeaders: _response, ...rest } = state.entry;
		this.options.logs?.network(tab.id, rest);
	}

	private requestStarted(tab: Tab, p: CdpParams): void {
		const cdpId = str(p.requestId);
		if (!cdpId) return;
		const request = record(p.request);
		const headers = record(request.headers);
		const previous = tab.hops.get(cdpId);
		const url = clip(this.redact(maskUrl(str(request.url))), 4096);
		const at = num(p.timestamp) ?? 0;
		if (previous && p.redirectResponse !== undefined) {
			const response = record(p.redirectResponse);
			previous.entry.status = num(response.status) ?? 0;
			previous.entry.statusText = str(response.statusText);
			previous.entry.redirectedTo = url;
			previous.entry.finished = true;
			previous.entry.durationMs = Math.max(0, Math.round((at - previous.startTs) * 1000));
			previous.entry.responseHeaders = maskHeaders(record(response.headers));
			this.settle(tab, previous);
		}
		const hop = previous ? previous.hop + 1 : 0;
		const frame = str(p.frameId);
		const entry: NetworkEntry = {
			seq: ++tab.networkSeq,
			id: hop === 0 ? cdpId : `${cdpId}:${hop}`,
			url,
			method: str(request.method) || "GET",
			type: str(p.type) || "Other",
			startedAt: Date.now(),
			finished: false,
			...(frame ? { frame } : {}),
			requestHeaders: maskHeaders(headers),
		};
		const state: RequestState = {
			entry,
			cdpId,
			startTs: at,
			contentType: header(headers, "content-type"),
			hasPostData: request.hasPostData === true || typeof request.postData === "string",
			hop,
		};
		tab.hops.set(cdpId, state);
		this.pushNetwork(tab, state);
	}

	private responseReceived(tab: Tab, p: CdpParams): void {
		const state = tab.hops.get(str(p.requestId));
		if (!state) return;
		const response = record(p.response);
		state.entry.status = num(response.status) ?? 0;
		state.entry.statusText = str(response.statusText);
		state.entry.mimeType = str(response.mimeType);
		state.entry.responseHeaders = maskHeaders(record(response.headers));
	}

	private requestEnded(tab: Tab, p: CdpParams, failed: boolean): void {
		const cdpId = str(p.requestId);
		const state = tab.hops.get(cdpId);
		if (!state) return;
		tab.hops.delete(cdpId);
		const at = num(p.timestamp);
		state.entry.finished = true;
		if (at !== undefined)
			state.entry.durationMs = Math.max(0, Math.round((at - state.startTs) * 1000));
		if (failed) {
			state.entry.failed = true;
			state.entry.errorText = clip(
				str(p.errorText) || (p.canceled === true ? "canceled" : "failed"),
			);
		} else {
			const bytes = num(p.encodedDataLength);
			if (bytes !== undefined) state.entry.encodedBytes = bytes;
		}
		this.settle(tab, state);
	}

	private browserEvent(browser: Browser, cdp: Cdp, method: string, p: CdpParams): void {
		switch (method) {
			case "Target.attachedToTarget": {
				if (typeof p.sessionId === "string" && isTargetInfo(p.targetInfo))
					this.attached(browser, cdp, p.sessionId, p.targetInfo);
				return;
			}
			case "Target.targetInfoChanged": {
				if (!isTargetInfo(p.targetInfo)) return;
				const tab = browser.byTarget.get(p.targetInfo.targetId);
				if (tab) this.infoChanged(tab, p.targetInfo);
				return;
			}
			case "Target.targetDestroyed": {
				const targetId = str(p.targetId);
				browser.skip.delete(targetId);
				const tab = browser.byTarget.get(targetId);
				if (tab) this.pageDestroyed(tab);
				return;
			}
			case "Target.targetCrashed": {
				const tab = browser.byTarget.get(str(p.targetId));
				if (!tab || tab.crashed) return;
				// A crashed page is loaded again.
				tab.crashed = true;
				tab.dialog = null;
				this.options.hooks?.detached?.(this.handleOf(tab), "the page crashed");
				this.log(`tabs: ${tab.id}: the page crashed; reloading it`);
				void cdp.send("Page.reload", {}, tab.session).catch(() => {});
				this.changed();
				return;
			}
			case "Target.detachedFromTarget": {
				const tab =
					typeof p.sessionId === "string" ? browser.bySession.get(p.sessionId) : undefined;
				if (tab)
					this.options.hooks?.detached?.(this.handleOf(tab), "the tab's session was detached");
				return;
			}
			case "Browser.downloadWillBegin":
				this.downloadBegins(browser, p);
				return;
			case "Browser.downloadProgress":
				this.downloadProgress(p);
				return;
		}
	}

	private downloadBegins(browser: Browser, p: CdpParams): void {
		const guid = str(p.guid);
		if (!/^[A-Za-z0-9-]{1,64}$/.test(guid)) return;
		// A page's main frame has its target's id.
		const tab = browser.byTarget.get(str(p.frameId));
		const owner = tab?.id ?? "other";
		const id = `${owner}-dl-${++this.nextDownload}`;
		const name = safeFileName(str(p.suggestedFilename) || "download");
		const download: DownloadInfo = {
			id,
			guid,
			tabId: owner,
			profile: browser.profile,
			name,
			path: join(downloadsDir(this.options.state), "incoming", guid),
			url: clip(this.redact(maskUrl(str(p.url))), 4096),
			mimeType: mimeTypeOf(name),
			state: "running",
			bytes: 0,
			total: 0,
			startedAt: Date.now(),
		};
		this.downloadsByGuid.set(guid, download);
		if (tab) {
			this.options.used?.(tab.id);
			tab.downloads.push(download);
			if (tab.downloads.length > BROWSER_LIMITS.downloads) tab.downloads.shift();
		} else this.options.profileUsed?.(browser.profile);
		this.changed();
	}

	private downloadProgress(p: CdpParams): void {
		const download = this.downloadsByGuid.get(str(p.guid));
		if (download?.state !== "running") return;
		download.bytes = num(p.receivedBytes) ?? 0;
		const total = num(p.totalBytes) ?? 0;
		if (total > 0) download.total = total;
		if (p.state === "inProgress") return;
		this.downloadsByGuid.delete(download.guid);
		if (p.state === "completed") {
			// Kept as `<home>/downloads/<id>/<name>`, as the downloads log names it.
			const dir = join(downloadsDir(this.options.state), download.id);
			const path = join(dir, download.name);
			try {
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				renameSync(download.path, path);
				download.path = path;
			} catch (error) {
				this.log(`tabs: download ${download.id}: ${errorText(error)}`);
			}
			download.state = "done";
			download.total = download.total || download.bytes;
		} else {
			download.state = "failed";
			rmSync(download.path, { force: true });
		}
		const of = this.tabs.get(download.tabId);
		if (of) this.options.used?.(of.id);
		else this.options.profileUsed?.(download.profile);
		this.options.logs?.download({
			at: Date.now(),
			tabId: download.tabId,
			id: download.id,
			url: download.url,
			name: download.name,
			path: download.path,
			bytes: download.bytes,
			mimeType: download.mimeType,
			state: download.state === "done" ? "completed" : "cancelled",
		});
		this.changed();
	}
}
