// What an agent's page tools ask of a tab and what they answer: the read and act operations, their arguments
// checked where they arrive, snapshot refs, and the result shapes. Pure: data in, data out. The engine that
// answers them is src/main/pageControl.ts.

import { CONSOLE_LEVELS, type ConsoleLevel, isWebUrl } from "./browser.js";

export type Obj = Record<string, unknown>;

export const PAGE_LIMITS = {
	snapshotDefault: 24_000,
	snapshotMax: 200_000,
	waitDefaultMs: 5000,
	waitMaxMs: 30_000,
	screenshotWidth: 1280,
	/** Text an action types or fills, in characters. */
	text: 100_000,
} as const;

export const READ_OPS = ["state", "snapshot", "screenshot", "console", "network"] as const;
export const ACT_OPS = ["navigate", "action"] as const;
export type ReadOp = (typeof READ_OPS)[number];
export type ActOp = (typeof ACT_OPS)[number];
export type BrowserOp = ReadOp | ActOp;

export function isActOp(op: BrowserOp): op is ActOp {
	return (ACT_OPS as ReadonlyArray<string>).includes(op);
}

export function isBrowserOp(value: unknown): value is BrowserOp {
	return (
		(READ_OPS as ReadonlyArray<unknown>).includes(value) ||
		(ACT_OPS as ReadonlyArray<unknown>).includes(value)
	);
}

export const NAVIGATIONS = ["url", "back", "forward", "reload", "stop"] as const;
export type Navigation = (typeof NAVIGATIONS)[number];

export const ACTIONS = [
	"click",
	"dblclick",
	"rightclick",
	"hover",
	"fill",
	"type",
	"press",
	"select",
	"check",
	"uncheck",
	"scroll",
	"drag",
] as const;
export type ActionKind = (typeof ACTIONS)[number];

/** What an act waits for after it acts. Every condition given must hold. */
export interface WaitFor {
	/** Text that appears somewhere in the page's main frame. */
	text?: string;
	/** Text that is no longer in the main frame. */
	textGone?: string;
	/** A substring of the main frame's URL. */
	url?: string;
	/** A snapshot ref that resolves. */
	ref?: string;
	/** The page stops loading. */
	load?: boolean;
	timeoutMs?: number;
}

export interface SnapshotArgs {
	maxLength?: number;
}

export interface ScreenshotArgs {
	format?: "jpeg" | "png";
	maxWidth?: number;
}

export interface ConsoleArgs {
	since?: number;
	level?: ConsoleLevel;
	text?: string;
	limit?: number;
}

export interface NetworkArgs {
	since?: number;
	/** CDP resource type: Document, XHR, Fetch, Script, Stylesheet, Image... */
	type?: string;
	failed?: boolean;
	text?: string;
	headers?: boolean;
	limit?: number;
}

export interface NavigateArgs {
	to: Navigation;
	url?: string;
	waitFor?: WaitFor;
	snapshot?: boolean;
}

export interface ActionArgs {
	action: ActionKind;
	ref?: string;
	x?: number;
	y?: number;
	text?: string;
	key?: string;
	values?: Array<string>;
	deltaX?: number;
	deltaY?: number;
	toRef?: string;
	toX?: number;
	toY?: number;
	waitFor?: WaitFor;
	snapshot?: boolean;
}

export interface CallArgs {
	state: Record<string, never>;
	snapshot: SnapshotArgs;
	screenshot: ScreenshotArgs;
	console: ConsoleArgs;
	network: NetworkArgs;
	navigate: NavigateArgs;
	action: ActionArgs;
}

// Results ------------------------------------------------------------------------------------------------------

/** Where the tab is, and whether it is loading. */
export interface Brief {
	url: string;
	title: string;
	loading: boolean;
}

/** What the tab is doing now. `runtime` changes whenever the tab attaches again: its refs go stale. */
export interface PageState {
	runtime: string;
	url: string;
	title: string;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	/** CSS pixels. */
	viewport: { width: number; height: number; deviceScaleFactor: number };
	debugger: "attached" | "detached";
	/** Whether the page is shown: the front tab of a window (document.visibilityState). */
	visible: boolean;
}

export interface SnapshotResult {
	state: PageState;
	snapshot: string;
	truncated: boolean;
	/** Nodes left out because of `maxLength`. */
	omitted: number;
	/** What the snapshot could not see, in words: a frame that failed, a canvas. */
	uninspected: Array<string>;
}

export interface ScreenshotResult {
	state: PageState;
	mimeType: "image/jpeg" | "image/png";
	/** Base64. Empty when `blank`. */
	data: string;
	width: number;
	height: number;
	/** Image pixels per CSS pixel: a point (x, y) in the image is (x / scale, y / scale) on the page. */
	scale: number;
	/** The capture came back empty. */
	blank: boolean;
}

/** What an act did. */
export interface ActResult {
	outcome: "done";
	before: Brief;
	after: Brief;
	/** Addresses of windows the page opened while acting: each is a tab of its own. */
	popups: Array<string>;
	/** A page dialog open now. It blocks the page until it is answered. */
	dialog?: { type: string; message: string };
	waited?: { met: boolean; ms: number; unmet: Array<string> };
	/** Something worth knowing that did not stop the act: the element was covered, a drop may not fire. */
	warnings: Array<string>;
	snapshot?: SnapshotResult;
}

// Refs ---------------------------------------------------------------------------------------------------------

/** A ref's runtime is the tab id (up to 16) and up to 4 more characters. */
const REF = /^[a-z0-9]{1,20}\.\d{1,9}\.\d{1,9}$/;

export function isRef(value: unknown): value is string {
	return typeof value === "string" && REF.test(value);
}

/**
 * A snapshot's handle on one element: `<runtime>.<document>.<n>`. The runtime is the tab's attach, the document
 * changes on every navigation to a new page, and `n` counts elements within it. A ref from another runtime or
 * document is stale, never quietly applied to whatever is there now.
 */
export function makeRef(runtime: string, doc: number, n: number): string {
	return `${runtime}.${doc}.${n}`;
}

export function parseRef(ref: string): { runtime: string; doc: number; n: number } | null {
	if (!isRef(ref)) return null;
	const [runtime, doc, n] = ref.split(".") as [string, string, string];
	return { runtime, doc: Number(doc), n: Number(n) };
}

// Arguments ----------------------------------------------------------------------------------------------------

function isObj(value: unknown): value is Obj {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStr(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length <= max;
}

function isInt(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function optInt(value: unknown, min: number, max: number): boolean {
	return value === undefined || isInt(value, min, max);
}

function optStr(value: unknown, max: number): boolean {
	return value === undefined || isStr(value, max);
}

function optBool(value: unknown): boolean {
	return value === undefined || typeof value === "boolean";
}

function optNum(value: unknown, min: number, max: number): boolean {
	return (
		value === undefined ||
		(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max)
	);
}

function optRef(value: unknown): boolean {
	return value === undefined || isRef(value);
}

const COORD = 100_000;

/** Copies out the named fields that are present. */
function pick<T>(o: Obj, keys: ReadonlyArray<string>): T {
	const out: Obj = {};
	for (const key of keys) if (o[key] !== undefined) out[key] = o[key];
	return out as T;
}

function asWaitFor(value: unknown): WaitFor | null {
	if (!isObj(value)) return null;
	const ok =
		optStr(value.text, 500) &&
		optStr(value.textGone, 500) &&
		optStr(value.url, 2000) &&
		optRef(value.ref) &&
		optBool(value.load) &&
		optInt(value.timeoutMs, 100, PAGE_LIMITS.waitMaxMs);
	if (!ok) return null;
	return pick<WaitFor>(value, ["text", "textGone", "url", "ref", "load", "timeoutMs"]);
}

/** Why an action's arguments do not make one action, in words. Null: they do. */
export function actionProblem(a: ActionArgs): string | null {
	const at = a.ref !== undefined || (a.x !== undefined && a.y !== undefined);
	if ((a.x === undefined) !== (a.y === undefined)) return "give x and y together";
	if (a.ref !== undefined && a.x !== undefined) return "give ref or x and y, not both";
	switch (a.action) {
		case "click":
		case "dblclick":
		case "rightclick":
		case "hover":
			return at ? null : `${a.action} needs ref, or x and y`;
		case "fill":
			if (a.ref === undefined) return "fill needs ref";
			return a.text === undefined ? "fill needs text" : null;
		case "type":
			return a.text === undefined ? "type needs text" : null;
		case "press":
			return a.key === undefined ? "press needs key, such as Enter or Control+A" : null;
		case "select":
			if (a.ref === undefined) return "select needs ref";
			return a.values?.length ? null : "select needs values";
		case "check":
		case "uncheck":
			return a.ref === undefined ? `${a.action} needs ref` : null;
		case "scroll":
			return a.deltaX === undefined && a.deltaY === undefined
				? "scroll needs deltaX or deltaY"
				: null;
		case "drag": {
			const to = a.toRef !== undefined || (a.toX !== undefined && a.toY !== undefined);
			if ((a.toX === undefined) !== (a.toY === undefined)) return "give toX and toY together";
			return at && to
				? null
				: "drag needs a start (ref, or x and y) and an end (toRef, or toX and toY)";
		}
	}
}

function snapshotArgs(o: Obj): SnapshotArgs | null {
	return optInt(o.maxLength, 1000, PAGE_LIMITS.snapshotMax) ? pick(o, ["maxLength"]) : null;
}

function screenshotArgs(o: Obj): ScreenshotArgs | null {
	return (o.format === undefined || o.format === "jpeg" || o.format === "png") &&
		optInt(o.maxWidth, 200, 2560)
		? pick(o, ["format", "maxWidth"])
		: null;
}

function consoleArgs(o: Obj): ConsoleArgs | null {
	return optInt(o.since, 0, Number.MAX_SAFE_INTEGER) &&
		(o.level === undefined || (CONSOLE_LEVELS as ReadonlyArray<unknown>).includes(o.level)) &&
		optStr(o.text, 500) &&
		optInt(o.limit, 1, 200)
		? pick(o, ["since", "level", "text", "limit"])
		: null;
}

function networkArgs(o: Obj): NetworkArgs | null {
	return optInt(o.since, 0, Number.MAX_SAFE_INTEGER) &&
		optStr(o.type, 40) &&
		optBool(o.failed) &&
		optStr(o.text, 500) &&
		optBool(o.headers) &&
		optInt(o.limit, 1, 200)
		? pick(o, ["since", "type", "failed", "text", "headers", "limit"])
		: null;
}

function navigateArgs(o: Obj): NavigateArgs | null {
	if (!(NAVIGATIONS as ReadonlyArray<unknown>).includes(o.to)) return null;
	if (o.to === "url" ? !isWebUrl(o.url) : o.url !== undefined) return null;
	if (!optBool(o.snapshot)) return null;
	const waitFor = o.waitFor === undefined ? undefined : asWaitFor(o.waitFor);
	if (waitFor === null) return null;
	return {
		...pick<NavigateArgs>(o, ["to", "url", "snapshot"]),
		...(waitFor ? { waitFor } : {}),
	};
}

function actionArgs(o: Obj): ActionArgs | null {
	const ok =
		(ACTIONS as ReadonlyArray<unknown>).includes(o.action) &&
		optRef(o.ref) &&
		optNum(o.x, 0, COORD) &&
		optNum(o.y, 0, COORD) &&
		optStr(o.text, PAGE_LIMITS.text) &&
		optStr(o.key, 64) &&
		(o.values === undefined ||
			(Array.isArray(o.values) &&
				o.values.length <= 64 &&
				o.values.every(function shortText(v: unknown) {
					return isStr(v, 500);
				}))) &&
		optNum(o.deltaX, -COORD, COORD) &&
		optNum(o.deltaY, -COORD, COORD) &&
		optRef(o.toRef) &&
		optNum(o.toX, 0, COORD) &&
		optNum(o.toY, 0, COORD) &&
		optBool(o.snapshot);
	const waitFor = o.waitFor === undefined ? undefined : asWaitFor(o.waitFor);
	if (!ok || waitFor === null) return null;
	const args: ActionArgs = {
		...pick<ActionArgs>(o, [
			"action",
			"ref",
			"x",
			"y",
			"text",
			"key",
			"values",
			"deltaX",
			"deltaY",
			"toRef",
			"toX",
			"toY",
			"snapshot",
		]),
		...(waitFor ? { waitFor } : {}),
	};
	return actionProblem(args) ? null : args;
}

/** A call's arguments, checked and copied out by name. Null: not arguments for that op. */
export function asCallArgs<K extends BrowserOp>(op: K, args: unknown): CallArgs[K] | null {
	if (!isObj(args)) return null;
	let parsed: unknown;
	switch (op) {
		case "state":
			parsed = {};
			break;
		case "snapshot":
			parsed = snapshotArgs(args);
			break;
		case "screenshot":
			parsed = screenshotArgs(args);
			break;
		case "console":
			parsed = consoleArgs(args);
			break;
		case "network":
			parsed = networkArgs(args);
			break;
		case "navigate":
			parsed = navigateArgs(args);
			break;
		case "action":
			parsed = actionArgs(args);
			break;
	}
	return (parsed ?? null) as CallArgs[K] | null;
}
