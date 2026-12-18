// The local status dashboard at `/status`, its JSON API under `/api/status`, and its static files under
// `/assets/status/` (web/status/) and `/assets/cse-kit/` (the pinned design kit, vendor/cse-kit/). Every request
// has already passed mcpServer.ts's Host and Origin checks (403) before a route here sees it.
//
// Signing in, with no password and no remote access:
//
// - `glasstab status` and the `status_link` tool give the link `http://127.0.0.1:<port>/status?token=<login>`.
//   `<login>` is derived from the daemon's token (HMAC), so the bearer token itself never reaches a browser's
//   address bar or history.
// - `GET /status?token=<login>` compares it in constant time, sets the `glasstab_session_<port>` cookie
//   (`HttpOnly; SameSite=Strict; Path=/`, its value derived from the token too) and answers 303 to `/status`, so
//   the token leaves the address bar. The port is in the cookie's name because a cookie is shared by every port
//   on 127.0.0.1: two daemons on two homes keep their own sessions.
// - A request with neither that cookie nor the bearer token gets 401: `/status` answers a short page that says
//   to run `glasstab status --open`; the API answers JSON.
// - A state-changing request (`POST /api/status/...`) also needs a JSON body and, unless it carries the bearer
//   token, a same-origin browser's `Origin` (or `Sec-Fetch-Site: same-origin`): 403 otherwise. The bearer token
//   is never sent by a browser on its own, so a form or a page on another site cannot act.
//
// Static files need no session: they are the public dashboard code and the kit's CSS, fonts and marks, and the
// 401 page uses them. Paths are checked segment by segment and resolved inside their folder (400 or 404).

import { createHmac } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { errorText, TAB_ID } from "../domain/browser.js";
import { RECORDING_LIMITS } from "../domain/browserRecording.js";
import { allowedOrigins, type Route, sendJson } from "./mcpServer.js";
import { PROFILE_ID } from "./profiles.js";
import { tokenMatches } from "./serverFile.js";

/** The package's root: `dist/main/status.js` and `.test-dist/main/status.js` are two folders down. */
const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** The dashboard's HTML, CSS and JS. */
export const WEB_DIR = join(PACKAGE_ROOT, "web", "status");
/** The pinned CSE design kit. */
export const KIT_DIR = join(PACKAGE_ROOT, "vendor", "cse-kit");

export const STATUS_PATH = "/status";
export const API_PATH = "/api/status";
const KIT_PREFIX = "/assets/cse-kit/";
const WEB_PREFIX = "/assets/status/";
/** The kit's folders the dashboard may load from; never `bin/`. */
const KIT_FOLDERS = new Set(["css", "fonts", "svg", "js", "LICENSES"]);
const ACTION_BODY_BYTES = 64 * 1024;

const TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".otf": "font/otf",
	".txt": "text/plain; charset=utf-8",
	".html": "text/html; charset=utf-8",
};

/** Every page and file the dashboard serves gets these: no remote loads, no framing, no referrer. */
const PAGE_HEADERS: Record<string, string> = {
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "no-referrer",
	"cross-origin-resource-policy": "same-origin",
};

function derive(token: string, label: string): string {
	return createHmac("sha256", token).update(label).digest("base64url");
}

/** The secret in the status link: derived from the daemon's token, never the token itself. Pure. */
export function loginToken(token: string): string {
	return derive(token, "glasstab status login v1");
}

/** The session cookie's value. Pure. */
export function sessionValue(token: string): string {
	return derive(token, "glasstab status session v1");
}

/** The session cookie's name on this port. Pure. */
export function sessionCookie(port: number): string {
	return `glasstab_session_${port}`;
}

/** The signed-in status link `glasstab status` prints. Pure. */
export function statusLink(port: number, token: string): string {
	return `http://127.0.0.1:${port}${STATUS_PATH}?token=${loginToken(token)}`;
}

/** A cookie's value from a `Cookie` header, or null. Pure. */
export function cookieOf(header: string | undefined, name: string): string | null {
	for (const part of (header ?? "").split(";")) {
		const at = part.indexOf("=");
		if (at < 0) continue;
		if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
	}
	return null;
}

/**
 * Why a state-changing browser request is refused, or null. `bearer`: it carries the daemon's token, which no
 * browser sends on its own. Otherwise the browser must say it comes from this page: a loopback `Origin` on this
 * port, or `Sec-Fetch-Site: same-origin`. Pure.
 */
export function csrfProblem(
	headers: {
		origin?: string | undefined;
		"sec-fetch-site"?: string | undefined;
		"content-type"?: string | undefined;
	},
	port: number,
	bearer: boolean,
): string | null {
	const type = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
	if (type !== "application/json") return "a status action takes a JSON body";
	if (bearer) return null;
	const origin = headers.origin?.trim().toLowerCase();
	if (origin !== undefined) {
		return allowedOrigins(port).includes(origin)
			? null
			: "requests from another origin are refused";
	}
	const site = headers["sec-fetch-site"]?.trim().toLowerCase();
	if (site === "same-origin") return null;
	return "a status action needs this page's Origin header";
}

/**
 * The file a static path names inside `root`, or why not: `bad` (a segment that is empty, `.` or `..`, or holds
 * a slash, a backslash or a NUL once decoded), `missing` (not a file there, or outside `root` after symlinks).
 * `rest` is the path after the prefix, still percent-encoded. Pure but for the file system.
 */
export function assetPath(
	root: string,
	rest: string,
	folders?: ReadonlySet<string>,
): { file: string } | { problem: "bad" | "missing" } {
	const segments: Array<string> = [];
	for (const raw of rest.split("/")) {
		let segment: string;
		try {
			segment = decodeURIComponent(raw);
		} catch {
			return { problem: "bad" };
		}
		if (segment === "" || segment === "." || segment === "..") return { problem: "bad" };
		if (/[/\\\0]/.test(segment)) return { problem: "bad" };
		segments.push(segment);
	}
	if (segments.length === 0) return { problem: "bad" };
	if (folders && (segments.length < 2 || !folders.has(segments[0] ?? "")))
		return { problem: "missing" };
	if (!Object.hasOwn(TYPES, extname(segments.at(-1) ?? "").toLowerCase()))
		return { problem: "missing" };
	const base = resolve(root);
	const file = resolve(base, ...segments);
	if (!file.startsWith(base + sep)) return { problem: "bad" };
	try {
		if (!statSync(file).isFile()) return { problem: "missing" };
		const realBase = realpathSync(base);
		if (!realpathSync(file).startsWith(realBase + sep)) return { problem: "missing" };
	} catch {
		return { problem: "missing" };
	}
	return { file };
}

/**
 * How the dashboard names a downloaded file by default, so the table never shows machine or temp paths: the
 * path relative to the GlassTab home with `/` separators (`downloads/report.txt`), or only the file's name
 * when it lies outside the home. The full path stays in the snapshot for the dashboard's `Copy path`. Pure.
 */
export function downloadDisplayPath(home: string, path: string): string {
	if (!path) return "";
	const rel = relative(resolve(home), resolve(path));
	if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
		return rel.split(sep).join("/");
	return basename(path);
}

/** What the dashboard reads and does: the daemon's registries (daemon.ts), or fakes in tests. */
export interface StatusPort {
	/** Everything the dashboard shows, in one JSON object. */
	snapshot(): Promise<Record<string, unknown>>;
	focusTab(tabId: string): Promise<unknown>;
	closeTab(tabId: string): Promise<unknown>;
	/** Writes the tab's buffered console and network log to disk now. */
	saveTabLog(tabId: string): Promise<unknown>;
	/** Starts or stops the recording in the tab. */
	recording(tabId: string, operation: "start" | "stop", name?: string): Promise<unknown>;
	readRecording(recordingId: string): Promise<unknown>;
	deleteRecording(recordingId: string): Promise<unknown>;
	createProfile(id: string, label?: string): Promise<unknown>;
	startProfile(id: string): Promise<unknown>;
	stopProfile(id: string): Promise<unknown>;
	cancelRun(runId: string): Promise<unknown>;
	/** A tab's saved log, newest last. */
	readLog(tabId: string, kind: "console" | "network", limit: number): Promise<unknown>;
}

export interface StatusOptions {
	token: string;
	port: StatusPort;
	webDir?: string;
	kitDir?: string;
	log?: (line: string) => void;
}

/** A refused or failed action, with its HTTP status. */
class StatusError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

function needId(value: string | undefined, pattern: RegExp, what: string): string {
	if (value === undefined || !pattern.test(value)) throw new StatusError(400, `invalid ${what}`);
	return value;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
	if (Number(request.headers["content-length"] ?? 0) > ACTION_BODY_BYTES)
		throw new StatusError(413, "the request is too large");
	const chunks: Array<Buffer> = [];
	let size = 0;
	for await (const chunk of request) {
		const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		size += piece.length;
		if (size > ACTION_BODY_BYTES) throw new StatusError(413, "the request is too large");
		chunks.push(piece);
	}
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (text === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new StatusError(400, "not JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new StatusError(400, "the body must be a JSON object");
	return parsed as Record<string, unknown>;
}

function optionalText(body: Record<string, unknown>, key: string, max: number): string | undefined {
	const value = body[key];
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || value.length > max) throw new StatusError(400, `invalid ${key}`);
	return value.trim() || undefined;
}

/** The status an action's error answers: a bad request, a missing thing, or a conflict. Pure. */
function errorStatus(error: unknown): number {
	if (error instanceof StatusError) return error.status;
	const text = errorText(error);
	if (/^(invalid|refused)\b/.test(text) || /\binvalid\b/.test(text)) return 400;
	if (/\bno (tab|recording|page run|run|profile)\b|not found|unknown/.test(text)) return 404;
	return 409;
}

function sendFile(
	request: IncomingMessage,
	response: ServerResponse,
	file: string,
	status = 200,
	cache = "no-cache",
): void {
	const body = readFileSync(file);
	response.writeHead(status, {
		"content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
		"content-length": String(body.length),
		"cache-control": cache,
		...PAGE_HEADERS,
	});
	response.end(request.method === "HEAD" ? undefined : body);
}

/** The dashboard's routes, for mcpServer.ts's `routes`. */
export function statusRoutes(options: StatusOptions): Array<Route> {
	const web = options.webDir ?? WEB_DIR;
	const kit = options.kitDir ?? KIT_DIR;
	const log = options.log ?? console.error;
	const login = loginToken(options.token);
	const session = sessionValue(options.token);
	const port = options.port;

	function signedIn(request: IncomingMessage, bearer: boolean, portNumber: number): boolean {
		return (
			bearer || tokenMatches(session, cookieOf(request.headers.cookie, sessionCookie(portNumber)))
		);
	}

	function locked(request: IncomingMessage, response: ServerResponse): void {
		const page = join(web, "locked.html");
		if (existsSync(page)) {
			sendFile(request, response, page, 401, "no-store");
			return;
		}
		response.writeHead(401, { "content-type": "text/plain; charset=utf-8", ...PAGE_HEADERS });
		response.end("Not signed in. Run `glasstab status --open` to open this page signed in.\n");
	}

	function statusPage(
		request: IncomingMessage,
		response: ServerResponse,
		context: Parameters<Route>[2],
	) {
		if (request.method !== "GET" && request.method !== "HEAD") {
			sendJson(response, 405, { error: "GET only" }, { allow: "GET" });
			return;
		}
		const given = context.url.searchParams.get("token");
		if (given !== null) {
			if (!tokenMatches(login, given)) {
				locked(request, response);
				return;
			}
			response.writeHead(303, {
				location: STATUS_PATH,
				"set-cookie": `${sessionCookie(context.port)}=${session}; HttpOnly; SameSite=Strict; Path=/`,
				"cache-control": "no-store",
				...PAGE_HEADERS,
			});
			response.end();
			return;
		}
		if (!signedIn(request, context.authorized, context.port)) {
			locked(request, response);
			return;
		}
		sendFile(request, response, join(web, "index.html"), 200, "no-store");
	}

	function staticFile(
		request: IncomingMessage,
		response: ServerResponse,
		root: string,
		rest: string,
		folders?: ReadonlySet<string>,
	): void {
		if (request.method !== "GET" && request.method !== "HEAD") {
			sendJson(response, 405, { error: "GET only" }, { allow: "GET" });
			return;
		}
		const found = assetPath(root, rest, folders);
		if ("problem" in found) {
			sendJson(response, found.problem === "bad" ? 400 : 404, {
				error: found.problem === "bad" ? "bad path" : "not found",
			});
			return;
		}
		sendFile(request, response, found.file);
	}

	/** `GET` reads under /api/status: the snapshot, a saved log, a recording. */
	async function read(segments: Array<string>, url: URL): Promise<unknown> {
		if (segments.length === 0) return port.snapshot();
		const [what, id] = segments;
		if (what === "logs" && segments.length === 2) {
			const kind = url.searchParams.get("kind") ?? "console";
			if (kind !== "console" && kind !== "network") throw new StatusError(400, "invalid kind");
			const limit = Number(url.searchParams.get("limit") ?? 200);
			if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
				throw new StatusError(400, "invalid limit");
			return port.readLog(needId(id, TAB_ID, "tab id"), kind, limit);
		}
		if (what === "recordings" && segments.length === 2)
			return port.readRecording(needId(id, ID, "recording id"));
		throw new StatusError(404, "not found");
	}

	/** `POST` actions under /api/status. */
	async function act(segments: Array<string>, body: Record<string, unknown>): Promise<unknown> {
		const [what, id, verb] = segments;
		if (what === "tabs" && segments.length === 3) {
			const tabId = needId(id, TAB_ID, "tab id");
			if (verb === "focus") return port.focusTab(tabId);
			if (verb === "close") return port.closeTab(tabId);
			if (verb === "save-log") return port.saveTabLog(tabId);
			if (verb === "recording") {
				const operation = body.operation;
				if (operation !== "start" && operation !== "stop")
					throw new StatusError(400, "operation must be start or stop");
				const name = optionalText(body, "name", RECORDING_LIMITS.name);
				return port.recording(tabId, operation, name);
			}
		}
		if (what === "profiles" && segments.length === 1) {
			const profile = optionalText(body, "id", 32);
			if (profile === undefined || !PROFILE_ID.test(profile))
				throw new StatusError(
					400,
					"invalid id: 1 to 32 lowercase letters, digits and dashes, starting with a letter or digit",
				);
			return port.createProfile(profile, optionalText(body, "label", 80));
		}
		if (what === "profiles" && segments.length === 3) {
			const profile = needId(id, PROFILE_ID, "profile id");
			if (verb === "start") return port.startProfile(profile);
			if (verb === "stop") return port.stopProfile(profile);
		}
		if (what === "recordings" && segments.length === 3 && verb === "delete")
			return port.deleteRecording(needId(id, ID, "recording id"));
		if (what === "runs" && segments.length === 3 && verb === "cancel")
			return port.cancelRun(needId(id, ID, "run id"));
		throw new StatusError(404, "not found");
	}

	async function api(
		request: IncomingMessage,
		response: ServerResponse,
		context: Parameters<Route>[2],
	): Promise<void> {
		if (!signedIn(request, context.authorized, context.port)) {
			sendJson(response, 401, {
				error: "not signed in: run `glasstab status --open`, or send Authorization: Bearer <token>",
			});
			return;
		}
		const rest = context.url.pathname.slice(API_PATH.length).replace(/^\/+|\/+$/g, "");
		let segments: Array<string>;
		try {
			segments = rest === "" ? [] : rest.split("/").map((s) => decodeURIComponent(s));
		} catch {
			sendJson(response, 400, { error: "bad path" });
			return;
		}
		try {
			if (request.method === "GET" || request.method === "HEAD") {
				sendJson(response, 200, await read(segments, context.url));
				return;
			}
			if (request.method !== "POST") {
				sendJson(response, 405, { error: "GET or POST only" }, { allow: "GET, POST" });
				return;
			}
			const problem = csrfProblem(
				{
					origin: request.headers.origin,
					"sec-fetch-site": header(request, "sec-fetch-site"),
					"content-type": request.headers["content-type"],
				},
				context.port,
				context.authorized,
			);
			if (problem) {
				sendJson(response, 403, { error: `forbidden: ${problem}` });
				return;
			}
			const body = await readJson(request);
			sendJson(response, 200, { ok: true, result: (await act(segments, body)) ?? null });
		} catch (error) {
			const status = errorStatus(error);
			if (status === 409) log(`status: ${context.url.pathname}: ${errorText(error)}`);
			sendJson(response, status, { error: errorText(error) });
		}
	}

	return [
		function dashboardRoute(request, response, context) {
			const path = context.url.pathname;
			if (path === STATUS_PATH || path === `${STATUS_PATH}/`) {
				statusPage(request, response, context);
				return true;
			}
			if (path.startsWith(KIT_PREFIX)) {
				staticFile(request, response, kit, path.slice(KIT_PREFIX.length), KIT_FOLDERS);
				return true;
			}
			if (path.startsWith(WEB_PREFIX)) {
				staticFile(request, response, web, path.slice(WEB_PREFIX.length));
				return true;
			}
			return false;
		},
		async function apiRoute(request, response, context) {
			const path = context.url.pathname;
			if (path !== API_PATH && !path.startsWith(`${API_PATH}/`)) return false;
			await api(request, response, context);
			return true;
		},
	];
}

function header(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return Array.isArray(value) ? value[0] : value;
}
