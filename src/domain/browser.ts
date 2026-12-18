// Shared browser types and pure helpers: what a tab, a target, a profile, a log entry, a dialog and a download
// look like, plus small URL and path helpers. Data in, data out: nothing here touches Chrome or the disk.

import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export const BROWSER_LIMITS = {
	/** Console entries and network requests a tab keeps in memory, newest last. */
	ring: 1000,
	/** Entries one read may return. */
	listDefault: 50,
	listMax: 200,
	/** One console message or URL, in characters. */
	entryText: 2000,
	/** Downloads a tab keeps in memory. */
	downloads: 200,
	/** A request or response body kept in memory, in bytes. */
	bodyBytes: 256 * 1024,
} as const;

// Ids ----------------------------------------------------------------------------------------------------------

/** A tab id: 1 to 16 of a-z and 0-9. Stable across daemon restarts. */
export const TAB_ID = /^[a-z0-9]{1,16}$/;

/** A Chrome target id as the DevTools protocol gives it. */
export const TARGET_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isTabId(value: unknown): value is string {
	return typeof value === "string" && TAB_ID.test(value);
}

export function isTargetId(value: unknown): value is string {
	return typeof value === "string" && TARGET_ID.test(value);
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A new random tab id of `length` characters, from `bytes` (random bytes; one per character). Pure. */
export function tabIdFrom(bytes: Uint8Array): string {
	return Array.from(bytes, function letter(b) {
		return ID_ALPHABET[b % ID_ALPHABET.length];
	}).join("");
}

// Errors -------------------------------------------------------------------------------------------------------

export const BROWSER_ERRORS = [
	"tab-not-found",
	/** The tab's debugger is not attached (the tab is closing, or its browser went away). */
	"detached",
	"timeout",
	"busy",
	/** A ref from an earlier page or an earlier start of the tab. Take a new snapshot. */
	"stale-ref",
	/** The element a ref or selector named is gone, hidden or not there. */
	"no-element",
	/** The configured policy refuses the call (cookies, local file uploads). */
	"refused",
	"invalid",
	"unsupported",
	"failed",
	"profile-not-found",
	"profile-exists",
	"bad-profile",
] as const;
export type BrowserErrorCode = (typeof BROWSER_ERRORS)[number];

export function isBrowserErrorCode(value: unknown): value is BrowserErrorCode {
	return (BROWSER_ERRORS as ReadonlyArray<unknown>).includes(value);
}

/** An error a browser call answers with: a stable code and a message for a person or an agent. */
export class BrowserError extends Error {
	constructor(
		readonly code: BrowserErrorCode,
		message: string,
	) {
		super(message);
		this.name = "BrowserError";
	}
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Tabs and targets ---------------------------------------------------------------------------------------------

/** A tab as the daemon lists it. */
export interface TabSummary {
	id: string;
	/** The profile whose Chrome the tab is in. */
	profile: string;
	url: string;
	title: string;
	loading: boolean;
	/** The tab last brought to the front, here or by hand. */
	focused: boolean;
	/** The daemon holds its DevTools session: false while its Chrome is gone. */
	attached: boolean;
	/** The tab whose page opened this one, if a page did (a popup). */
	openerId?: string;
	/** A page dialog (alert, confirm, prompt, beforeunload) open now. */
	dialog?: DialogInfo;
}

/** A page target as Chrome reports it (`Target.TargetInfo`). */
export interface TargetInfo {
	targetId: string;
	type: string;
	url: string;
	title: string;
	openerId?: string;
	browserContextId?: string;
}

export function isTargetInfo(value: unknown): value is TargetInfo {
	if (typeof value !== "object" || value === null) return false;
	const info = value as Record<string, unknown>;
	return (
		typeof info.targetId === "string" &&
		typeof info.type === "string" &&
		typeof info.url === "string" &&
		typeof info.title === "string"
	);
}

/** A frame of a tab's page. */
export interface FrameInfo {
	id: string;
	parentId?: string;
	url: string;
	name?: string;
}

export const DIALOG_TYPES = ["alert", "confirm", "prompt", "beforeunload"] as const;
export type DialogType = (typeof DIALOG_TYPES)[number];

/** A page dialog that is open. It blocks the page until it is answered. */
export interface DialogInfo {
	type: DialogType;
	message: string;
	defaultPrompt?: string;
	openedAt: number;
}

export function dialogType(value: unknown): DialogType {
	return (DIALOG_TYPES as ReadonlyArray<unknown>).includes(value) ? (value as DialogType) : "alert";
}

// Logs ---------------------------------------------------------------------------------------------------------

export const CONSOLE_LEVELS = ["error", "warning", "info", "log", "debug"] as const;
export type ConsoleLevel = (typeof CONSOLE_LEVELS)[number];

/** The console level of a CDP `Runtime.consoleAPICalled` type or `Log.entryAdded` level. Pure. */
export function consoleLevel(value: unknown): ConsoleLevel {
	switch (value) {
		case "error":
		case "assert":
			return "error";
		case "warning":
		case "warn":
			return "warning";
		case "info":
			return "info";
		case "debug":
		case "verbose":
		case "trace":
			return "debug";
		default:
			return "log";
	}
}

export interface ConsoleEntry {
	seq: number;
	at: number;
	level: ConsoleLevel;
	/** console.*, an uncaught exception, or the browser's own log (network errors, violations). */
	source: "console" | "exception" | "browser";
	text: string;
	url?: string;
	line?: number;
	column?: number;
}

export interface NetworkEntry {
	seq: number;
	/** The CDP request id, unique per tab and redirect hop. */
	id: string;
	url: string;
	method: string;
	/** CDP resource type: Document, XHR, Fetch, Script, Stylesheet, Image... */
	type: string;
	startedAt: number;
	status?: number;
	statusText?: string;
	mimeType?: string;
	/** The request went on to another URL (a redirect). */
	redirectedTo?: string;
	failed?: boolean;
	errorText?: string;
	durationMs?: number;
	encodedBytes?: number;
	frame?: string;
	finished: boolean;
	requestHeaders?: Record<string, string>;
	responseHeaders?: Record<string, string>;
}

// Downloads ----------------------------------------------------------------------------------------------------

export type DownloadState = "running" | "done" | "failed";

/** A download as the daemon lists it. */
export interface DownloadSummary {
	id: string;
	tabId: string;
	profile: string;
	name: string;
	path: string;
	url: string;
	mimeType: string;
	state: DownloadState;
	bytes: number;
	total: number;
	startedAt: number;
}

/** One line of the downloads log on disk. */
export interface DownloadRecord {
	at: number;
	tabId: string;
	id: string;
	url: string;
	name: string;
	path: string;
	bytes: number;
	mimeType: string;
	state: "completed" | "cancelled" | "interrupted";
}

const MIME_TYPES: Record<string, string> = {
	txt: "text/plain",
	json: "application/json",
	csv: "text/csv",
	html: "text/html",
	htm: "text/html",
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	svg: "image/svg+xml",
	zip: "application/zip",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	wav: "audio/wav",
};

/** A MIME type for a file name, by its extension. Pure. */
export function mimeTypeOf(name: string): string {
	const dot = name.lastIndexOf(".");
	const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
	return MIME_TYPES[ext] ?? "application/octet-stream";
}

/** A file name kept to a plain base name: no folders, no NUL, never `.` or `..`. Pure. */
export function safeFileName(name: string, fallback = "download"): string {
	const base = basename(name.replace(/\\/g, "/")).replace(/[\0/\\]/g, "_");
	return base && base !== "." && base !== ".." ? base.slice(0, 200) : fallback;
}

/** Whether `path` is `root` or lies inside it, after resolving both. Pure. */
export function isPathInside(root: string, path: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// URLs ---------------------------------------------------------------------------------------------------------

/** An http(s) URL of at most 4096 characters. */
export function isWebUrl(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 4096) return false;
	const url = URL.parse(value);
	return url !== null && (url.protocol === "http:" || url.protocol === "https:");
}

/** An address a tab may open: http(s) or about:blank. */
export function isOpenableUrl(value: unknown): value is string {
	return value === "about:blank" || isWebUrl(value);
}

/** Where a restored tab goes: its last http(s) address, else a blank page (an error page, a data: URL). */
export function restoredUrl(url: string): string {
	return isWebUrl(url) ? url : "about:blank";
}

/** The address of Chrome's own DevTools front end for a target, on its loopback debugging port. */
export function inspectorUrl(port: number, targetId: string): string {
	return `http://127.0.0.1:${port}/devtools/inspector.html?ws=127.0.0.1:${port}/devtools/page/${targetId}`;
}

/** A page that is a DevTools front end, not a tab: Chrome's own or one on the debugging port. Pure. */
export function isInspectorPage(url: string, port: number | null): boolean {
	return (
		url.startsWith("devtools://") ||
		(port !== null && url.startsWith(`http://127.0.0.1:${port}/devtools/`))
	);
}

// Text and headers ---------------------------------------------------------------------------------------------

export const REDACTED = "[redacted]";

/** Text cut to `max` characters, saying how much was cut. Pure. */
export function clip(text: string, max: number = BROWSER_LIMITS.entryText): string {
	return text.length <= max ? text : `${text.slice(0, max)}... (${text.length - max} more)`;
}
