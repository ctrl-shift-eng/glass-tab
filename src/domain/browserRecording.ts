// Recordings of what a person does in a tab, for an agent to turn into an automation.
// Pure: the shapes, the checks on what a page's recorder reports, and the outline an agent
// reads. The recorder is src/main/pageRecorder.ts, with the page script in recorderScript.ts.
// README → "Recordings".
//
// A recording is steps in time order: what was done (a click, a fill, a navigation, a
// download), the element it was done to, described when it happened, and notes the person
// marked along the way. The requests the page made beside them are kept too, so an agent can
// see what a click started and what a long wait was waiting for.

import { clip, REDACTED } from "./browser.js";

export const RECORDING_LIMITS = {
	/** Steps one recording keeps; later ones are counted, not kept. */
	steps: 2000,
	/** Requests one recording keeps (documents, fetches, XHR, event streams, sockets). */
	requests: 2000,
	/** Screenshots one recording keeps. */
	shots: 600,
	/** Recordings the server keeps. Starting another past this is refused. */
	recordings: 200,
	/** One report from a page's recorder, in characters. */
	event: 16_000,
	/** A filled value, a mark's text. */
	value: 2000,
	mark: 500,
	name: 80,
	/** Steps one outline read shows. */
	outlineDefault: 200,
	outlineMax: 500,
	/** A screenshot's longest side, in pixels. */
	shotWidth: 1024,
	/** One request's or response's body, in bytes; a longer one is cut and marked truncated. */
	body: 1024 * 1024,
	/** All the bodies one recording keeps, in bytes written; past it, counted and not kept. */
	bodies: 50 * 1024 * 1024,
	/** Characters of a body one read gives; `offset` reads on. */
	bodyRead: 200_000,
} as const;

/** What a page's recorder reports. */
export const PAGE_KINDS = [
	"click",
	"dblclick",
	"rightclick",
	"hover",
	"fill",
	"select",
	"check",
	"uncheck",
	"key",
	"submit",
	"scroll",
	"files",
	"drop",
] as const;
/** What the host records itself. */
export const HOST_KINDS = [
	"navigate",
	"download",
	"popup",
	"dialog",
	"mark",
	"paused",
	"resumed",
] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
export type StepKind = PageKind | (typeof HOST_KINDS)[number];

/** An element, described the moment it was acted on, before the page could change it. */
export type RecordTarget = {
	tag: string;
	role?: string;
	/** Its accessible name, as a screen reader would say it. */
	name?: string;
	text?: string;
	label?: string;
	placeholder?: string;
	testId?: string;
	id?: string;
	/** Selectors that each matched only this element, best first. */
	css: Array<string>;
	type?: string;
	href?: string;
	/** Where it was acted on, in the frame's CSS pixels. */
	x: number;
	y: number;
	/** The frame's url, when not the top page. */
	frame?: string;
};

export type FileInfo = { name: string; size: number; type: string };

export type Step = {
	/** 1-based, in time order. */
	n: number;
	/** Wall clock, ms. */
	at: number;
	/** `agent`: an agent's browser_action or navigate_browser did it. */
	by: "user" | "agent";
	kind: StepKind;
	/** The top page's url when it happened. */
	url: string;
	target?: RecordTarget;
	/** A fill's text, a key's name ("Enter", "Shift+Tab"), a navigation's or popup's url. */
	value?: string;
	/** The value was a password or a card number, and is not kept. */
	masked?: true;
	/** Done in a password, card number or one-time code field (a key pressed in one): it has no screenshot. */
	secret?: true;
	/** A select's chosen options. */
	values?: Array<string>;
	files?: Array<FileInfo>;
	/** Where a scroll ended. */
	scroll?: { x: number; y: number };
	/** A mark's note, a dialog's message, a page's title after a navigation. */
	text?: string;
	download?: { name: string; url: string; mimeType: string; bytes: number; state: string };
	/** A screenshot was taken after it (read_browser_recording with `step`). */
	shot?: true;
};

/** A body saved beside the recording, masked: `file` is relative to the recording's folder. */
export type SavedBody = {
	file: string;
	/** Bytes written. */
	bytes: number;
	mimeType: string;
	/** Longer than `RECORDING_LIMITS.body`, and cut there. */
	truncated?: true;
	/** Values masked as secrets. */
	masked?: number;
};

export type RecordedRequest = {
	id: string;
	at: number;
	method: string;
	url: string;
	type: string;
	status?: number;
	failed?: boolean;
	durationMs?: number;
	finished: boolean;
	/** The response's body (JSON or text), saved. */
	body?: SavedBody;
	/** What the page sent (a POST's JSON or form), saved. */
	sent?: SavedBody;
	/** A body seen and not kept, and why (HTML, JSON that does not parse, too large to mask whole). */
	notKept?: { body?: string; sent?: string };
};

/** `interrupted`: it says recording, but nothing is recording it (the app quit or crashed). */
export type RecordingEnd = "recording" | "stopped" | "page closed" | "interrupted";

export type RecordingFile = {
	version: 1;
	id: string;
	name: string;
	startedAt: number;
	endedAt: number | null;
	ended: RecordingEnd;
	start: { url: string; title: string };
	steps: Array<Step>;
	requests: Array<RecordedRequest>;
	/** Past the limits: counted, not kept. */
	dropped: { steps: number; requests: number; shots: number; bodies?: number };
};

export type RecordingSummary = {
	id: string;
	name: string;
	startedAt: number;
	endedAt: number | null;
	ended: RecordingEnd;
	url: string;
	steps: number;
	marks: number;
};

/** What a guest is recording now, for the address bar and record_browser_actions. */
export type RecordStatus = {
	active: boolean;
	paused: boolean;
	id?: string;
	name?: string;
	startedAt?: number;
	steps: number;
	marks: number;
};

export const RECORD_OPERATIONS = ["start", "stop", "pause", "resume", "mark", "delete"] as const;

const RECORDING_ID = /^r[a-z0-9]{6,31}$/;
export function isRecordingId(x: unknown): x is string {
	return typeof x === "string" && RECORDING_ID.test(x);
}
/** A saved body's file, relative to its recording's folder: `bodies/12.json`, `bodies/13-sent.txt`. */
const BODY_FILE = /^bodies\/\d{1,6}(-sent)?\.(json|txt)$/;
export function isBodyFile(x: unknown): x is string {
	return typeof x === "string" && BODY_FILE.test(x);
}

export function makeRecordingId(now: number, random: number): string {
	return `r${now.toString(36)}${Math.floor(random * 36 ** 4)
		.toString(36)
		.padStart(4, "0")}`;
}

/** A name a person typed: one line, trimmed, bounded. Empty: none. */
export function recordingName(x: unknown): string {
	if (typeof x !== "string") return "";
	return x
		.replace(/\p{Cc}+/gu, " ")
		.trim()
		.slice(0, RECORDING_LIMITS.name);
}

export function summarize(r: RecordingFile): RecordingSummary {
	return {
		id: r.id,
		name: r.name,
		startedAt: r.startedAt,
		endedAt: r.endedAt,
		ended: r.ended,
		url: r.start.url,
		steps: r.steps.filter((s) => s.kind !== "mark").length,
		marks: r.steps.filter((s) => s.kind === "mark").length,
	};
}

/** What to tell an agent so it turns a recording into an automation (the status page shows it). */
export function recordingPrompt(r: Pick<RecordingSummary, "id" | "name">): string {
	return `Automate the GlassTab recording ${r.id} (${JSON.stringify(r.name)}). Read it with read_browser_recording on the gtab MCP server, marks first. For a page plugin, follow the page-plugin skill; for a script, use the GlassTab browser helper. Run it on the tab and fix it with me.`;
}

// What a page's recorder reports ---------------------------------------------------------

type Obj = Record<string, unknown>;
function isObj(x: unknown): x is Obj {
	return typeof x === "object" && x !== null && !Array.isArray(x);
}

function num(x: unknown, max = 1e7): number {
	return typeof x === "number" && Number.isFinite(x)
		? Math.max(-max, Math.min(max, Math.round(x)))
		: 0;
}

function text(x: unknown, max = 200): string | undefined {
	if (typeof x !== "string") return undefined;
	const t = x.replace(/\s+/g, " ").trim();
	return t ? clip(t, max) : undefined;
}

function asTarget(x: unknown): RecordTarget | undefined {
	if (!isObj(x)) return undefined;
	const tag = text(x.tag, 32);
	if (!tag) return undefined;
	const out: RecordTarget = {
		tag: tag.toLowerCase(),
		css: Array.isArray(x.css)
			? x.css.slice(0, 3).flatMap((c) => (typeof c === "string" && c ? [clip(c, 300)] : []))
			: [],
		x: num(x.x, 1e5),
		y: num(x.y, 1e5),
	};
	for (const k of [
		"role",
		"name",
		"text",
		"label",
		"placeholder",
		"testId",
		"id",
		"type",
	] as const) {
		const v = text(x[k], k === "text" || k === "name" ? 120 : 80);
		if (v) out[k] = v;
	}
	const href = text(x.href, 500);
	if (href) out.href = href;
	const frame = text(x.frame, 500);
	if (frame) out.frame = frame;
	return out;
}

function asFiles(x: unknown): Array<FileInfo> | undefined {
	if (!Array.isArray(x)) return undefined;
	return x.slice(0, 32).flatMap((f) =>
		isObj(f) && typeof f.name === "string"
			? [
					{
						name: clip(f.name, 255),
						size: Math.max(0, num(f.size, Number.MAX_SAFE_INTEGER)),
						type: text(f.type, 100) ?? "",
					},
				]
			: [],
	);
}

/** A page's step, without what the host adds (n, by, url, shot). */
export type PageStep = Omit<Step, "n" | "by" | "url" | "shot">;

/**
 * One report from a page's recorder, checked and bounded. The recorder runs in a world the
 * page's own scripts cannot reach, but what it read came from the page: never trusted
 * further than its shape. A secret field's value is dropped here too, whatever the page said.
 */
export function asPageEvent(raw: string, now: number): PageStep | null {
	if (raw.length > RECORDING_LIMITS.event) return null;
	let o: unknown;
	try {
		o = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isObj(o) || !(PAGE_KINDS as ReadonlyArray<unknown>).includes(o.kind)) return null;
	const kind = o.kind as PageKind;
	// The page's clock can be anything; a report is about now, give or take a debounce.
	const at = typeof o.at === "number" && Math.abs(o.at - now) < 60_000 ? Math.round(o.at) : now;
	const step: PageStep = { at, kind };
	const target = asTarget(o.target);
	if (target) step.target = target;
	if (kind === "fill") {
		if (o.secret === true) {
			step.value = REDACTED;
			step.masked = true;
		} else step.value = typeof o.value === "string" ? clip(o.value, RECORDING_LIMITS.value) : "";
	}
	if (kind === "key") {
		const key = text(o.value, 64);
		if (!key) return null;
		step.value = key;
	}
	if (o.secret === true && kind !== "fill") step.secret = true;
	if (kind === "select" && Array.isArray(o.values))
		step.values = o.values
			.slice(0, 64)
			.flatMap((v) => (typeof v === "string" ? [clip(v, 200)] : []));
	if (kind === "files" || kind === "drop") step.files = asFiles(o.files) ?? [];
	if (kind === "scroll") step.scroll = { x: num(o.scrollX), y: num(o.scrollY) };
	if (kind !== "scroll" && kind !== "submit" && kind !== "key" && !step.target) return null;
	return step;
}

/**
 * What the recorder script says beside the steps: the value now in a password field (`secret`), never a step and
 * never written, and whether a password field has the focus (`focus`), so no screenshot is taken meanwhile.
 */
export type SecretReport = { kind: "secret"; value: string } | { kind: "focus"; secret: boolean };

/** A report of the recorder script's that is a `SecretReport`, checked. Null: not one. */
export function asSecretReport(raw: string): SecretReport | null {
	if (raw.length > RECORDING_LIMITS.event) return null;
	let o: unknown;
	try {
		o = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isObj(o)) return null;
	if (o.kind === "secret" && typeof o.value === "string")
		return { kind: "secret", value: o.value.slice(0, RECORDING_LIMITS.value) };
	if (o.kind === "focus" && typeof o.secret === "boolean")
		return { kind: "focus", secret: o.secret };
	return null;
}

// The outline an agent reads -----------------------------------------------------------

/** 5.1 MB, 812 KB, 90 B. */
export function bytes(n: number): string {
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
	if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
	return `${n} B`;
}

/** m:ss, or h:mm:ss. */
export function clock(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const mm = Math.floor((s % 3600) / 60);
	const ss = String(s % 60).padStart(2, "0");
	return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

function quote(s: string): string {
	return JSON.stringify(s);
}

/** How a step's element reads: `button "Generate"`, else its tag and best selector. */
export function describeTarget(t: RecordTarget): string {
	const who = t.role ?? t.tag;
	const name = t.name ?? t.label ?? t.text ?? t.placeholder;
	const where = t.frame ? ` (in frame ${t.frame})` : "";
	if (name) return `${who} ${quote(name)}${where}`;
	return `${who} ${t.testId ? `[data-testid=${quote(t.testId)}]` : (t.css[0] ?? `at ${t.x},${t.y}`)}${where}`;
}

/** A request's url, without the origin when it is the page's own. */
function shortUrl(url: string, page: string): string {
	try {
		const u = new URL(url);
		const p = new URL(page);
		return u.origin === p.origin ? `${u.pathname}${u.search}` : url;
	} catch {
		return url;
	}
}
/** The bodies a request has saved: `[sent bodies/3-sent.json] [body bodies/4.json]`. */
function bodyNote(r: RecordedRequest): string {
	const sent = r.sent
		? ` [sent ${r.sent.file}]`
		: r.notKept?.sent
			? ` [sent not kept: ${r.notKept.sent}]`
			: "";
	const body = r.body
		? ` [body ${r.body.file}]`
		: r.notKept?.body
			? ` [body not kept: ${r.notKept.body}]`
			: "";
	return `${sent}${body}`;
}

function requestLine(r: RecordedRequest, page: string): string {
	return `${r.method} ${clip(shortUrl(r.url, page), 120)} ${r.failed ? "failed" : r.finished ? (r.status ?? "?") : "pending"}${r.durationMs !== undefined && r.durationMs >= 1000 ? ` (${(r.durationMs / 1000).toFixed(1)}s)` : ""}${bodyNote(r)}`;
}

/** Requests a step started: those begun soon after it and before the next. */
const STARTED_MS = 3000;
/** A stretch with no steps this long is shown as a wait, with what the page asked for during it. */
const WAIT_MS = 10_000;

function stepLine(s: Step): string {
	const what = s.target ? describeTarget(s.target) : "";
	switch (s.kind) {
		case "mark":
			return `✎ ${quote(s.text ?? "")}`;
		case "paused":
			return "⏸ paused: nothing was recorded until resumed";
		case "resumed":
			return "▶ resumed";
		case "navigate":
			return `${s.value ?? s.url}${s.text ? `  (${quote(s.text)})` : ""}`;
		case "popup":
			return `opened a window: ${s.value ?? ""}`;
		case "dialog":
			return `${s.value ?? "dialog"} ${quote(s.text ?? "")}`;
		case "download": {
			const d = s.download;
			return d ? `${d.name} (${bytes(d.bytes)}, ${d.state}) from ${d.url}` : "download";
		}
		case "fill":
			return `${what} ← ${s.masked ? REDACTED : quote(s.value ?? "")}`;
		case "select":
			return `${what} ← ${(s.values ?? []).map(quote).join(", ")}`;
		case "files":
		case "drop":
			return `${what} ← ${(s.files ?? []).map((f) => `${f.name} (${bytes(f.size)})`).join(", ") || "no files"}`;
		case "key":
			return `${s.value ?? ""}${what ? ` in ${what}` : ""}`;
		case "scroll":
			return `${what || "page"} to ${s.scroll?.x ?? 0},${s.scroll?.y ?? 0}`;
		default:
			return what;
	}
}

/**
 * The recording as text: one line per step with its time from the start, the requests a
 * step started, marks in place, and long waits with what the page polled during them.
 * `from`/`limit` page through steps by number.
 */
export function recordingOutline(
	r: RecordingFile,
	opts: { from?: number; limit?: number } = {},
): { text: string; next: number | null } {
	const from = opts.from ?? 1;
	const limit = Math.min(
		opts.limit ?? RECORDING_LIMITS.outlineDefault,
		RECORDING_LIMITS.outlineMax,
	);
	const sum = summarize(r);
	const end = r.endedAt ?? r.steps.at(-1)?.at ?? r.startedAt;
	const lines = [
		`# ${r.name || r.id} · ${sum.steps} steps · ${sum.marks} marks · ${clock(end - r.startedAt)} · ${r.ended}`,
		`# started at ${r.start.url}${r.start.title ? ` (${quote(r.start.title)})` : ""}`,
	];
	const dropped = Object.entries(r.dropped).filter(([, n]) => n > 0);
	if (dropped.length)
		lines.push(`# past the limits, not kept: ${dropped.map(([k, n]) => `${n} ${k}`).join(", ")}`);
	const saved = r.requests.reduce((n, q) => n + (q.body ? 1 : 0) + (q.sent ? 1 : 0), 0);
	if (saved)
		lines.push(
			`# ${saved} bodies saved, secrets masked: [body …] what came back, [sent …] what the page sent; read one with body`,
		);
	lines.push(
		"# times are from the start; → requests a step started; … a wait, with what the page asked for meanwhile",
	);
	const steps = r.steps.filter((s) => s.n >= from);
	const shown = steps.slice(0, limit);
	const width = String(r.steps.at(-1)?.n ?? 1).length;
	if (from <= 1) {
		const first = r.steps[0]?.at ?? Number.POSITIVE_INFINITY;
		const before = r.requests.filter((q) => q.at < first);
		if (before.length) lines.push(`${" ".repeat(width + 2)}before the first step:`);
		for (const q of before.slice(0, 8))
			lines.push(`${" ".repeat(width + 9)}→ ${requestLine(q, r.start.url)}`);
		if (before.length > 8) lines.push(`${" ".repeat(width + 9)}→ … ${before.length - 8} more`);
	}
	for (const [i, s] of shown.entries()) {
		const next = steps[i + 1]?.at ?? r.endedAt ?? Number.POSITIVE_INFINITY;
		const page = s.url || r.start.url;
		if (s.kind === "mark" || s.kind === "paused" || s.kind === "resumed") {
			lines.push(`${" ".repeat(width + 2)}${stepLine(s)}`);
		} else {
			const who = s.by === "agent" ? " (agent)" : "";
			lines.push(
				`${String(s.n).padStart(width)}  ${clock(s.at - r.startedAt).padStart(5)}  ${s.kind.padEnd(10)} ${stepLine(s)}${who}${s.shot ? "  [shot]" : ""}`,
			);
		}
		// The last step's window takes in a request made the same millisecond the recording ended.
		const after = r.requests.filter(
			(q) => q.at >= s.at && (q.at < next || (!steps[i + 1] && q.at === next)),
		);
		const started = after.filter((q) => q.at < s.at + STARTED_MS);
		for (const q of started.slice(0, 4))
			lines.push(`${" ".repeat(width + 9)}→ ${requestLine(q, page)}`);
		if (started.length > 4) lines.push(`${" ".repeat(width + 9)}→ … ${started.length - 4} more`);
		if (Number.isFinite(next) && next - s.at >= WAIT_MS) {
			const during = after.filter((q) => q.at >= s.at + STARTED_MS);
			const groups = new Map<string, Array<RecordedRequest>>();
			for (const q of during) {
				const key = `${q.method} ${clip(shortUrl(q.url, page).split("?")[0] ?? "", 100)}`;
				groups.set(key, [...(groups.get(key) ?? []), q]);
			}
			const polled = [...groups]
				.slice(0, 4)
				.map(([k, qs]) => {
					const last = qs.at(-1) as RecordedRequest;
					return `${k} ×${qs.length}, last ${last.failed ? "failed" : (last.status ?? "pending")}${bodyNote(last)}`;
				})
				.join(" · ");
			lines.push(
				`${" ".repeat(width + 2)}… ${clock(next - s.at)} with no steps${polled ? ` · ${polled}` : ""}`,
			);
		}
	}
	const rest = steps[limit];
	return { text: lines.join("\n"), next: rest ? rest.n : null };
}
