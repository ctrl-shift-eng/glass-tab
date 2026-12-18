// The advanced page commands, checked where they arrive: evaluate, raw CDP, request and response bodies,
// downloads, dialogs, browser storage (`read_browser_storage`, `write_browser_storage`), staged files and
// uploads, and recordings of what a person does (browserRecording.ts). Pure: the policy each call runs under is
// handed in, and the engine that runs them is src/main/pageControl.ts.
//
// Two things are refused unless the person running GlassTab opts in:
//
// - Cookies. A cookie is a login. `read_browser_storage` and `write_browser_storage` refuse the `cookies` store,
//   and raw CDP refuses every cookie command, unless GlassTab runs with `--allow-cookies` or
//   `GLASSTAB_ALLOW_COOKIES=1`.
// - Files on this machine. `upload_browser_files` takes base64 files and staged file ids. A host path is refused
//   unless GlassTab runs with `--allow-local-uploads` (any regular file) or `--upload-dir <dir>` (regular files
//   strictly inside that directory, links followed).

import {
	isBodyFile,
	isRecordingId,
	RECORD_OPERATIONS,
	RECORDING_LIMITS,
} from "./browserRecording.js";

export type Obj = Record<string, unknown>;

export const ADVANCED_LIMITS = {
	/** One piece of bytes a read answers (a body, a download, a CDP answer). */
	chunk: 1024 * 1024,
	/** One file sent whole with upload_browser_files, and one piece of a staged one. */
	upload: 4 * 1024 * 1024,
	/** One file sent in pieces with stage_browser_file. */
	staged: 64 * 1024 * 1024,
	/** Everything GlassTab keeps on disk for uploads. */
	artifact: 256 * 1024 * 1024,
	/** Files staged at once. */
	stagedFiles: 64,
	/** Files one upload gives an input. */
	uploadFiles: 8,
	script: 100_000,
	/** A CSS selector naming a file input. */
	selector: 1024,
	/** A storage key, database or cache name. */
	storageKey: 1000,
	/** Entries one storage read answers. */
	storageRows: 200,
	/** A host path. */
	path: 4096,
} as const;

/** How long an upload waits for the file chooser its click opens. */
export const CHOOSER_MS = 5_000;

// The policy ---------------------------------------------------------------------------------------------------

/** What the person running GlassTab allowed. The defaults refuse cookies and host paths. */
export interface ControlPolicy {
	/** `--allow-cookies` or `GLASSTAB_ALLOW_COOKIES=1`. */
	allowCookies: boolean;
	/** `--allow-local-uploads` or `GLASSTAB_ALLOW_LOCAL_UPLOADS=1`: any regular file on this machine. */
	allowLocalUploads: boolean;
	/** `--upload-dir <dir>` (repeatable) or `GLASSTAB_UPLOAD_DIRS` (path-list): files strictly inside them. */
	uploadDirs: Array<string>;
}

export const DEFAULT_POLICY: ControlPolicy = {
	allowCookies: false,
	allowLocalUploads: false,
	uploadDirs: [],
};

export type Env = Record<string, string | undefined>;

function flag(value: string | undefined): boolean {
	return value !== undefined && /^(?:1|true|yes|on)$/i.test(value.trim());
}

/**
 * The policy from the command line and the environment: a flag turns a permission on, an environment variable
 * does too. `delimiter` splits `GLASSTAB_UPLOAD_DIRS` (`:` on macOS and Linux). Pure.
 */
export function controlPolicy(
	args: ReadonlyArray<string>,
	env: Env = {},
	delimiter = ":",
): ControlPolicy {
	const uploadDirs: Array<string> = [];
	let allowCookies = flag(env.GLASSTAB_ALLOW_COOKIES);
	let allowLocalUploads = flag(env.GLASSTAB_ALLOW_LOCAL_UPLOADS);
	for (const dir of (env.GLASSTAB_UPLOAD_DIRS ?? "").split(delimiter))
		if (dir.trim()) uploadDirs.push(dir.trim());
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--allow-cookies") allowCookies = true;
		else if (arg === "--allow-local-uploads") allowLocalUploads = true;
		else if (arg === "--upload-dir") {
			const dir = args[i + 1];
			if (dir?.trim()) uploadDirs.push(dir.trim());
			i++;
		} else if (arg.startsWith("--upload-dir=")) {
			const dir = arg.slice("--upload-dir=".length).trim();
			if (dir) uploadDirs.push(dir);
		}
	}
	return { allowCookies, allowLocalUploads, uploadDirs };
}

export const COOKIE_REFUSAL =
	"cookies are blocked: a cookie is a login. Start GlassTab with --allow-cookies (or GLASSTAB_ALLOW_COOKIES=1) to read or change them";

export const LOCAL_UPLOAD_REFUSAL =
	"uploading a file from this machine's disk is blocked: send it as base64 (files) or stage it with stage_browser_file (fileIds). Start GlassTab with --allow-local-uploads to allow any local file, or --upload-dir <dir> to allow files inside one directory";

// Checks -------------------------------------------------------------------------------------------------------

function object(value: unknown): value is Obj {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown, max = 4096): value is string {
	return typeof value === "string" && value.length <= max;
}

function integer(value: unknown, min: number, max: number): value is number {
	return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
}

function optional(value: unknown, check: (value: unknown) => boolean): boolean {
	return value === undefined || check(value);
}

function one(value: unknown, choices: ReadonlyArray<string>): boolean {
	return typeof value === "string" && choices.includes(value);
}

// One character class, no repeated group: a group repeated over megabytes runs the regex engine out of stack.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A file's name on disk: a base name, nothing that could leave its folder. */
export function isFileName(value: unknown): value is string {
	return (
		str(value, 255) &&
		/^[^/\\]+$/.test(value) &&
		!value.includes(String.fromCharCode(0)) &&
		value !== "." &&
		value !== ".."
	);
}

/** Strict base64 of at most `maxBytes` bytes. */
export function isBase64(
	value: unknown,
	maxBytes: number = ADVANCED_LIMITS.upload,
): value is string {
	return str(value, Math.ceil(maxBytes / 3) * 4) && value.length % 4 === 0 && BASE64.test(value);
}

/** Bound output before it crosses a wire. Oversized values remain explicitly truncated. */
export function boundedValue(value: unknown, max: number = ADVANCED_LIMITS.chunk): Obj {
	const json = JSON.stringify(value ?? null) ?? "null";
	const bytes = new TextEncoder().encode(json).length;
	return bytes <= max
		? { value: value ?? null, truncated: false }
		: { json: json.slice(0, max / 2), truncated: true, totalBytes: bytes };
}

// Raw CDP ------------------------------------------------------------------------------------------------------

/** Every protocol command that reads, writes or clears cookies. */
export const COOKIE_COMMANDS: ReadonlySet<string> = new Set([
	"Network.getCookies",
	"Network.getAllCookies",
	"Network.setCookie",
	"Network.setCookies",
	"Network.deleteCookies",
	"Network.clearBrowserCookies",
	"Storage.getCookies",
	"Storage.setCookies",
	"Storage.clearCookies",
	"Page.getCookies",
	"Page.deleteCookie",
]);

export function isCookieCommand(method: unknown): boolean {
	return typeof method === "string" && COOKIE_COMMANDS.has(method);
}

/** Domains a tab's raw CDP may reach. Browser, Target, SystemInfo and the like stay the daemon's. */
const GUEST_DOMAINS =
	/^(Accessibility|Animation|CacheStorage|CSS|DOM|DOMDebugger|DOMStorage|Emulation|Input|IndexedDB|Log|Network|Overlay|Page|Performance|Runtime|Debugger)\.[A-Za-z]+$/;

/**
 * Commands that would reach this machine's disk, another browser or the daemon's own control: a download folder
 * (`setDownloadBehavior`), a file input's path (`setFileInputFiles`, `getFileInfo`), a `file:` load
 * (`loadNetworkResource`), a crash or close, a navigation the daemon must follow (`navigate`), and a page saved whole
 * (`captureSnapshot`: MHTML carries its fields' values).
 */
const HOST_COMMANDS =
	/[.](crash|close|navigate|navigateToHistoryEntry|setFileInputFiles|getFileInfo|setDownloadBehavior|loadNetworkResource|captureSnapshot)$/;

/** A drag that carries files from this machine, or names any. */
function dragsFiles(params: unknown): boolean {
	if (!object(params) || params.data === undefined) return false;
	const data = params.data;
	if (!object(data)) return true;
	return data.files !== undefined || data.filenames !== undefined;
}

/**
 * Why a raw CDP command may not run on a tab, in words. Null: it may. Cookie commands are refused unless the policy
 * allows cookies; with it they run, the Storage domain's cookie commands included.
 */
export function cdpProblem(
	method: unknown,
	params: unknown,
	policy: Pick<ControlPolicy, "allowCookies">,
): string | null {
	if (!str(method, 120)) return "method must be a protocol method name";
	if (params !== undefined && !object(params)) return "params must be an object";
	if (isCookieCommand(method)) return policy.allowCookies ? null : COOKIE_REFUSAL;
	if (!GUEST_DOMAINS.test(method))
		return `${method} is outside the domains a tab may use (Accessibility, CSS, DOM, Emulation, Input, IndexedDB, Network, Page, Runtime and the like)`;
	if (HOST_COMMANDS.test(method)) return `${method} would reach past the tab; it is not allowed`;
	if (method === "Input.dispatchDragEvent" && dragsFiles(params))
		return "a drag may not carry files from this machine; use upload_browser_files";
	return null;
}

// Storage ------------------------------------------------------------------------------------------------------

export const STORES = ["local", "session", "indexeddb", "caches", "cookies"] as const;
export type Store = (typeof STORES)[number];
export const STORAGE_OPERATIONS = ["set", "delete", "clear"] as const;
export type StorageOperation = (typeof STORAGE_OPERATIONS)[number];

export interface StorageReadArgs {
	store: Store;
	/** An IndexedDB database or a cache's name. */
	name?: string;
	/** A local or session key, an IndexedDB object store, or a cached request's URL. */
	key?: string;
	start?: number;
	limit?: number;
	/** An IndexedDB record's key. */
	recordKey?: unknown;
}

export interface CookieInput {
	name: string;
	value: string;
	path?: string;
	secure?: boolean;
	httpOnly?: boolean;
	sameSite?: "Strict" | "Lax" | "None";
	/** Seconds since the epoch. */
	expires?: number;
}

export interface StorageWriteArgs {
	store: Store;
	operation: StorageOperation;
	name?: string;
	key?: string;
	recordKey?: unknown;
	/** A local or session value, or an IndexedDB record as JSON. */
	value?: string;
	/** The cookie `set` writes; its URL is the page's own. */
	cookie?: CookieInput;
}

function isRecordKey(value: unknown): boolean {
	if (typeof value === "string") return value.length <= ADVANCED_LIMITS.storageKey;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.length <= 16 && value.every(isRecordKey);
	return false;
}

function cookieProblem(value: unknown): string | null {
	if (!object(value)) return "set needs cookie: { name, value }";
	if (!str(value.name, 4096) || !value.name) return "cookie needs a name";
	if (!str(value.value, 4096)) return "cookie needs a value";
	if (value.domain !== undefined || value.url !== undefined)
		return "a cookie's domain and URL are the page's own";
	if (!optional(value.path, (x) => str(x, 1024))) return "invalid cookie path";
	if (!optional(value.secure, (x) => typeof x === "boolean")) return "invalid cookie secure";
	if (!optional(value.httpOnly, (x) => typeof x === "boolean")) return "invalid cookie httpOnly";
	if (!optional(value.sameSite, (x) => one(x, ["Strict", "Lax", "None"])))
		return "invalid cookie sameSite";
	if (!optional(value.expires, (x) => typeof x === "number" && Number.isFinite(x)))
		return "invalid cookie expires";
	return null;
}

/**
 * Why storage arguments are not a storage call, in words. Null: they are. `write`: a `write_browser_storage` call.
 * The `cookies` store is refused here unless the policy allows cookies.
 */
export function storageProblem(
	a: unknown,
	write: boolean,
	policy: Pick<ControlPolicy, "allowCookies">,
): string | null {
	if (!object(a)) return "expected arguments";
	if (!one(a.store, STORES)) return `store must be one of ${STORES.join(", ")}`;
	if (a.store === "cookies" && !policy.allowCookies) return COOKIE_REFUSAL;
	if (
		!optional(a.start, (x) => integer(x, 0, 1e6)) ||
		!optional(a.limit, (x) => integer(x, 1, ADVANCED_LIMITS.storageRows))
	)
		return "invalid storage range";
	if (
		!optional(a.name, (x) => str(x, ADVANCED_LIMITS.storageKey)) ||
		!optional(a.key, (x) => str(x, ADVANCED_LIMITS.storageKey))
	)
		return "invalid storage key";
	if (!optional(a.recordKey, isRecordKey))
		return "recordKey must be a string, a number or an array of them";
	if (!write) return null;
	if (!one(a.operation, STORAGE_OPERATIONS)) return "operation must be set, delete or clear";
	if (!optional(a.value, (x) => str(x, ADVANCED_LIMITS.chunk))) return "value is too long";
	const store = a.store as Store;
	if (store === "cookies") {
		if (a.operation === "set") return cookieProblem(a.cookie);
		if (a.operation === "delete" && !str(a.key, 4096))
			return "delete needs key (the cookie's name)";
		return null;
	}
	if ((store === "local" || store === "session") && a.operation !== "clear" && !str(a.key, 1000))
		return `${a.operation} needs key`;
	if (store === "caches" && a.operation === "set")
		return "caches cannot be set; build the response with evaluate_browser";
	if (a.operation === "set" && (store === "local" || store === "session" || store === "indexeddb"))
		if (!str(a.value, ADVANCED_LIMITS.chunk)) return "set needs value";
	if (store === "indexeddb" && a.operation === "set") {
		if (!str(a.name, 1000) || !str(a.key, 1000))
			return "set needs name (the database) and key (the object store)";
		try {
			JSON.parse(String(a.value));
		} catch {
			return "an IndexedDB value is JSON";
		}
	}
	if (
		(store === "indexeddb" || store === "caches") &&
		a.operation === "delete" &&
		!str(a.name, 1000)
	)
		return "delete needs name";
	return null;
}

/**
 * The page script that reads or writes the page's local, session, IndexedDB or Cache Storage for checked storage
 * arguments (cookies are the engine's, over CDP). Evaluated in the page, it resolves to the result.
 */
export function storageScript(a: StorageReadArgs | StorageWriteArgs, write: boolean): string {
	const args = JSON.stringify(a);
	return `(async () => {
const a = ${args};
const write = ${write ? "true" : "false"};
const start = a.start ?? 0, limit = a.limit ?? ${ADVANCED_LIMITS.storageRows};
const page = (rows) => ({ entries: rows.slice(start, start + limit), total: rows.length, next: start + limit < rows.length ? start + limit : null });
if (a.store === 'local' || a.store === 'session') {
  const s = a.store === 'local' ? localStorage : sessionStorage;
  if (write) {
    if (a.operation === 'clear') s.clear();
    else if (a.operation === 'delete') s.removeItem(a.key);
    else s.setItem(a.key, a.value);
    return { changed: true };
  }
  if (a.key !== undefined) return { key: a.key, value: s.getItem(a.key) };
  const keys = Object.keys(s);
  return page(keys.map((key) => ({ key, value: s.getItem(key) })));
}
if (a.store === 'caches') {
  const names = await caches.keys();
  if (write) {
    if (a.operation === 'clear') { for (const n of names.filter((n) => !a.name || n === a.name)) await caches.delete(n); }
    else if (a.key) { if (!names.includes(a.name)) throw Error('cache does not exist'); await (await caches.open(a.name)).delete(a.key); }
    else await caches.delete(a.name);
    return { changed: true };
  }
  if (!a.name) return page(names);
  if (!names.includes(a.name)) throw Error('cache does not exist');
  const c = await caches.open(a.name);
  if (!a.key) return page((await c.keys()).map((r) => ({ url: r.url, method: r.method })));
  const r = await c.match(a.key);
  if (!r) return { unavailable: 'not cached' };
  if (r.type === 'opaque') return { unavailable: 'opaque response', status: r.status };
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.length > ${ADVANCED_LIMITS.chunk}) return { unavailable: 'response too large', totalBytes: b.length };
  let t = ''; for (let i = 0; i < b.length; i++) t += String.fromCharCode(b[i]);
  return { status: r.status, headers: Object.fromEntries(r.headers), data: btoa(t), encoding: 'base64', totalBytes: b.length };
}
const names = await indexedDB.databases();
if (!a.name && !write) return page(names.map((d) => ({ name: d.name, version: d.version })));
if (write && a.operation !== 'set' && !a.key) {
  const remove = (n) => new Promise((resolve, reject) => { const r = indexedDB.deleteDatabase(n); r.onsuccess = () => resolve(true); r.onerror = () => reject(r.error); r.onblocked = () => reject(Error('database is open')); });
  if (a.operation === 'clear') { for (const d of names.filter((d) => !a.name || d.name === a.name)) await remove(d.name); }
  else await remove(a.name);
  return { changed: true };
}
if (!names.some((d) => d.name === a.name)) throw Error('database does not exist');
const db = await new Promise((resolve, reject) => { const r = indexedDB.open(a.name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
try {
  const stores = Array.from(db.objectStoreNames);
  if (!a.key) return { stores };
  if (!stores.includes(a.key)) throw Error('object store does not exist');
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(a.key, write ? 'readwrite' : 'readonly');
    const s = tx.objectStore(a.key);
    let value;
    if (write) {
      if (a.operation === 'clear') s.clear();
      else if (a.operation === 'set') { if (a.recordKey === undefined || s.keyPath !== null) s.put(JSON.parse(a.value)); else s.put(JSON.parse(a.value), a.recordKey); }
      else { if (a.recordKey === undefined) throw Error('delete needs recordKey'); s.delete(a.recordKey); }
      value = { changed: true };
    } else if (a.recordKey !== undefined) {
      const r = s.get(a.recordKey); r.onsuccess = () => { value = { recordKey: a.recordKey, value: r.result ?? null }; };
    } else {
      const rows = []; let skipped = false; const r = s.openCursor();
      r.onsuccess = () => { const c = r.result; if (c && start && !skipped) { skipped = true; c.advance(start); return; } if (c && rows.length < limit) { rows.push({ key: c.key, value: c.value }); c.continue(); } else value = { entries: rows, next: c ? start + rows.length : null }; };
    }
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || Error('transaction aborted'));
  });
} finally { db.close(); }
})()`;
}

// Staging and uploads ------------------------------------------------------------------------------------------

export interface StageArgs {
	name: string;
	/** Base64 of this piece. */
	data: string;
	/** The file this piece continues. None: a new file. */
	fileId?: string;
	/** Where this piece starts in the file: 0 for a new one. */
	offset?: number;
}

export function stageProblem(a: unknown): string | null {
	if (!object(a)) return "expected arguments";
	if (!isFileName(a.name)) return "name must be a plain file name";
	if (!isBase64(a.data)) return "data must be strict base64 of at most 4 MiB";
	if (!optional(a.fileId, (x) => str(x, 128))) return "invalid fileId";
	if (
		a.fileId === undefined
			? !(a.offset === undefined || a.offset === 0)
			: !integer(a.offset, 1, ADVANCED_LIMITS.staged)
	)
		return "offset must be where this piece continues the staged file";
	return null;
}

export interface InlineFile {
	name: string;
	/** Base64. */
	data: string;
}

export interface UploadArgs {
	/** A snapshot ref: a file input, or a button that opens the page's file chooser. */
	ref?: string;
	/** A CSS selector naming a file input in the main document. */
	selector?: string;
	/** Which match of `selector`, 0-based. */
	nth?: number;
	/** Files staged with stage_browser_file. */
	fileIds?: Array<string>;
	/** Files sent whole, as base64. */
	files?: Array<InlineFile>;
	/** Files on this machine's disk: refused unless the policy allows them. */
	paths?: Array<string>;
}

/**
 * Why upload arguments are not an upload, in words. Null: they are. Host `paths` are refused unless the policy
 * allows local uploads or names upload directories; which paths are inside them is the engine's to check on disk.
 */
export function uploadProblem(
	a: unknown,
	policy: Pick<ControlPolicy, "allowLocalUploads" | "uploadDirs">,
): string | null {
	if (!object(a)) return "expected arguments";
	const hasRef = a.ref !== undefined;
	const hasSelector = a.selector !== undefined;
	if (hasRef === hasSelector) return "upload needs exactly one of ref or selector";
	if (hasRef && !str(a.ref, 128)) return "invalid ref";
	if (hasSelector && !(str(a.selector, ADVANCED_LIMITS.selector) && a.selector.trim()))
		return `selector must be a CSS selector of at most ${ADVANCED_LIMITS.selector} characters`;
	if (a.nth !== undefined) {
		if (!hasSelector) return "nth needs a selector";
		if (!integer(a.nth, 0, Number.MAX_SAFE_INTEGER)) return "nth must be a non-negative integer";
	}
	const files = a.files ?? [];
	const ids = a.fileIds ?? [];
	const paths = a.paths ?? [];
	if (!Array.isArray(files) || !Array.isArray(ids) || !Array.isArray(paths))
		return "files, fileIds and paths are lists";
	if (paths.length > 0) {
		if (!policy.allowLocalUploads && policy.uploadDirs.length === 0) return LOCAL_UPLOAD_REFUSAL;
		for (const path of paths)
			if (!str(path, ADVANCED_LIMITS.path) || !path.startsWith("/"))
				return "each path must be an absolute path on this machine";
	}
	const count = files.length + ids.length + paths.length;
	if (count === 0) return "upload needs files, fileIds or paths";
	if (count > ADVANCED_LIMITS.uploadFiles)
		return `one upload takes at most ${ADVANCED_LIMITS.uploadFiles} files`;
	if (
		!ids.every(function isId(id: unknown) {
			return str(id, 128);
		})
	)
		return "invalid fileIds";
	let total = 0;
	for (const file of files) {
		if (!object(file) || !isFileName(file.name) || !isBase64(file.data))
			return "each file needs a plain name and strict base64 data of at most 4 MiB";
		total += String(file.data).length;
	}
	if (total > Math.ceil((2 * ADVANCED_LIMITS.upload) / 3) * 4)
		return "inline files total at most 8 MiB; stage larger ones with stage_browser_file";
	return null;
}

// Other commands -----------------------------------------------------------------------------------------------

/** Why `evaluate` arguments are not an evaluation. Null: they are. */
export function evaluateProblem(a: unknown): string | null {
	if (!object(a)) return "expected arguments";
	if (!str(a.expression, ADVANCED_LIMITS.script) || !a.expression.trim())
		return `expression must be JavaScript of at most ${ADVANCED_LIMITS.script} characters`;
	if (!optional(a.awaitPromise, (x) => typeof x === "boolean")) return "invalid awaitPromise";
	return null;
}

/** Why a byte range (offset and maxBytes) is not one. Null: it is. */
export function rangeProblem(a: Obj): string | null {
	return optional(a.offset, (x) => integer(x, 0, ADVANCED_LIMITS.artifact)) &&
		optional(a.maxBytes, (x) => integer(x, 1, ADVANCED_LIMITS.chunk))
		? null
		: "invalid byte range";
}

export const RECORDING_COMMANDS = [
	"record",
	"record-status",
	"recordings",
	"recording-read",
] as const;
export type RecordingCommand = (typeof RECORDING_COMMANDS)[number];

/** Recording arguments: what `Recorder.call` takes. */
export type RecordingArgs = Obj & { command: RecordingCommand };

/** Why recording arguments are not a recording call. Null: they are. */
export function recordingProblem(a: unknown): string | null {
	if (!object(a)) return "expected arguments";
	switch (a.command) {
		case "record":
			if (!one(a.operation, RECORD_OPERATIONS))
				return `operation must be one of ${RECORD_OPERATIONS.join(", ")}`;
			if (!optional(a.name, (x) => str(x, RECORDING_LIMITS.name))) return "name is too long";
			if (a.operation === "mark" && !(str(a.text, RECORDING_LIMITS.mark) && String(a.text).trim()))
				return "mark needs text";
			if (a.operation === "delete" && !isRecordingId(a.recordingId))
				return "delete needs a recordingId";
			return null;
		case "record-status":
			return null;
		case "recordings":
			return optional(a.start, (x) => integer(x, 0, 1e6)) &&
				optional(a.limit, (x) => integer(x, 1, RECORDING_LIMITS.recordings))
				? null
				: "invalid range";
		case "recording-read":
			return isRecordingId(a.recordingId) &&
				optional(a.format, (x) => one(x, ["outline", "json"])) &&
				optional(a.from, (x) => integer(x, 1, 1e6)) &&
				optional(a.limit, (x) => integer(x, 1, RECORDING_LIMITS.outlineMax)) &&
				optional(a.step, (x) => integer(x, 1, 1e6)) &&
				optional(a.body, isBodyFile) &&
				optional(a.offset, (x) => integer(x, 0, 1e8))
				? null
				: "recording-read needs a recordingId and a valid range";
		default:
			return "unknown recording command";
	}
}
