// GlassTab-managed Chrome for Testing: Google's official builds, downloaded from the Chrome for Testing
// "last known good versions" list into `<home>/browser/<version>/`. `<home>/browser/current.json` names the build
// in use (no symlinks). `installBrowser` installs one when there is none; `upgradeBrowser` moves to the newest
// stable build and records the profile versions it is allowed to move forward (the `Last Version` guard,
// chrome.ts). Every network, archive and clock dependency is injected so tests run offline.

import { spawn, spawnSync } from "node:child_process";
import {
	createWriteStream,
	existsSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { errorText } from "../domain/browser.js";
import { browserDir } from "./state.js";
import { extractZip, zipPath } from "./zip.js";

export const KNOWN_GOOD_URL =
	"https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

export type CftPlatform = "mac-arm64" | "mac-x64" | "linux64";
export type CftChannel = "Stable" | "Beta" | "Dev" | "Canary";

export class BrowserInstallError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BrowserInstallError";
	}
}

/** The Chrome for Testing platform for a Node platform and architecture. Throws for one v0.1 does not support. */
export function cftPlatform(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): CftPlatform {
	if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
	if (platform === "linux" && arch === "x64") return "linux64";
	throw new BrowserInstallError(
		`Chrome for Testing has no build for ${platform}-${arch} that GlassTab supports; pass --chrome or set GLASSTAB_CHROME`,
	);
}

/** The browser executable inside an extracted Chrome for Testing archive, as a forward-slash relative path. */
export function executableIn(platform: CftPlatform): string {
	if (platform === "linux64") return "chrome-linux64/chrome";
	const app = "Google Chrome for Testing";
	return `chrome-${platform}/${app}.app/Contents/MacOS/${app}`;
}

/** Compares dotted version numbers: negative when `a` is older than `b`. Pure. */
export function compareVersions(a: string, b: string): number {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff < 0 ? -1 : 1;
	}
	return 0;
}

const VERSION = /^\d+\.\d+\.\d+\.\d+$/;

export interface KnownGood {
	channel: CftChannel;
	version: string;
	url: string;
}

/** The download for `platform` on `channel` from the known-good versions JSON. Throws when it is not there. Pure. */
export function parseKnownGood(
	json: unknown,
	platform: CftPlatform,
	channel: CftChannel = "Stable",
): KnownGood {
	const channels =
		typeof json === "object" && json !== null
			? (json as { channels?: unknown }).channels
			: undefined;
	const entry =
		typeof channels === "object" && channels !== null
			? (channels as Record<string, unknown>)[channel]
			: undefined;
	if (typeof entry !== "object" || entry === null)
		throw new BrowserInstallError(`the Chrome for Testing list has no ${channel} channel`);
	const { version, downloads } = entry as { version?: unknown; downloads?: unknown };
	if (typeof version !== "string" || !VERSION.test(version))
		throw new BrowserInstallError(`the Chrome for Testing ${channel} entry has no valid version`);
	const chrome =
		typeof downloads === "object" && downloads !== null
			? (downloads as { chrome?: unknown }).chrome
			: undefined;
	const match = Array.isArray(chrome)
		? chrome.find(function forPlatform(d: unknown) {
				return (
					typeof d === "object" && d !== null && (d as { platform?: unknown }).platform === platform
				);
			})
		: undefined;
	const url = (match as { url?: unknown } | undefined)?.url;
	if (typeof url !== "string" || !/^https:\/\//.test(url))
		throw new BrowserInstallError(`Chrome for Testing ${version} has no ${platform} download`);
	return { channel, version, url };
}

// current.json -------------------------------------------------------------------------------------------------

/** `<home>/browser/current.json`: the managed build in use. */
export interface CurrentRecord {
	version: string;
	platform: CftPlatform;
	/** The executable, relative to `<home>/browser/<version>/`, with forward slashes. */
	executable: string;
	installedAt: string;
	/**
	 * Profile versions an explicit `upgradeBrowser` allowed this build to open: a profile last opened by one of these
	 * may move forward to `version` without `allowUpgrade`.
	 */
	acceptedFrom: Array<string>;
}

export function currentFile(state: string): string {
	return join(browserDir(state), "current.json");
}

/** The record from its text, or null when it is not one. Pure. */
export function parseCurrent(text: string): CurrentRecord | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.version !== "string" || !VERSION.test(r.version)) return null;
	if (r.platform !== "mac-arm64" && r.platform !== "mac-x64" && r.platform !== "linux64")
		return null;
	if (typeof r.executable !== "string" || r.executable.split("/").includes("..")) return null;
	const accepted = Array.isArray(r.acceptedFrom)
		? r.acceptedFrom.filter(function valid(v: unknown): v is string {
				return typeof v === "string" && VERSION.test(v);
			})
		: [];
	return {
		version: r.version,
		platform: r.platform,
		executable: r.executable,
		installedAt: typeof r.installedAt === "string" ? r.installedAt : "",
		acceptedFrom: accepted,
	};
}

export function readCurrent(state: string): CurrentRecord | null {
	try {
		return parseCurrent(readFileSync(currentFile(state), "utf8"));
	} catch {
		return null;
	}
}

async function writeCurrent(state: string, record: CurrentRecord): Promise<void> {
	const file = currentFile(state);
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(record, null, 1)}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** A managed build that is installed: where it is and what it may open. */
export interface ManagedBrowser {
	version: string;
	platform: CftPlatform;
	/** The absolute path of the executable. */
	path: string;
	dir: string;
	acceptedFrom: Array<string>;
}

/** The managed build `current.json` names, when its executable is there. */
export function managedChrome(
	state: string,
	exists: (path: string) => boolean = existsSync,
): ManagedBrowser | null {
	const current = readCurrent(state);
	if (!current) return null;
	const dir = join(browserDir(state), current.version);
	const path = zipPath(dir, current.executable);
	if (!exists(path)) return null;
	return {
		version: current.version,
		platform: current.platform,
		path,
		dir,
		acceptedFrom: current.acceptedFrom,
	};
}

/** The installed managed versions on disk, oldest first. */
export function installedVersions(state: string): Array<string> {
	let names: Array<string> = [];
	try {
		names = readdirSync(browserDir(state));
	} catch {}
	return names
		.filter(function isVersion(name) {
			return VERSION.test(name);
		})
		.sort(compareVersions);
}

// Installing ---------------------------------------------------------------------------------------------------

export interface InstallDeps {
	fetch: (url: string) => Promise<Response>;
	/** Extracts a zip archive into a folder. */
	extract: (zip: string, dest: string) => Promise<void>;
	platform: NodeJS.Platform;
	arch: string;
	now: () => Date;
	log: (line: string) => void;
}

function hasCommand(command: string): boolean {
	const found = spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" });
	return found.status === 0 && (found.stdout ?? "").trim() !== "";
}

function run(command: string, args: Array<string>): Promise<void> {
	return new Promise(function running(resolve, reject) {
		const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", function collect(chunk: Buffer) {
			stderr = (stderr + chunk.toString("utf8")).slice(-2000);
		});
		child.once("error", reject);
		child.once("exit", function exited(code) {
			if (code === 0) resolve();
			else reject(new BrowserInstallError(`${command} exited ${code}: ${stderr.trim()}`));
		});
	});
}

/**
 * The default extractor: `ditto` on macOS (it keeps an app bundle exactly), `unzip` on Linux when installed, and
 * the built-in Node extractor otherwise.
 */
export async function extractArchive(zip: string, dest: string): Promise<void> {
	if (process.platform === "darwin" && existsSync("/usr/bin/ditto")) {
		await run("/usr/bin/ditto", ["-x", "-k", zip, dest]);
		return;
	}
	if (process.platform !== "darwin" && hasCommand("unzip")) {
		await mkdir(dest, { recursive: true });
		await run("unzip", ["-q", "-o", zip, "-d", dest]);
		return;
	}
	extractZip(zip, dest);
}

export function defaultInstallDeps(): InstallDeps {
	return {
		fetch: function get(url) {
			return fetch(url);
		},
		extract: extractArchive,
		platform: process.platform,
		arch: process.arch,
		now: function now() {
			return new Date();
		},
		log: function log(line) {
			console.error(line);
		},
	};
}

async function latest(
	deps: InstallDeps,
	platform: CftPlatform,
	channel: CftChannel,
): Promise<KnownGood> {
	let answer: Response;
	try {
		answer = await deps.fetch(KNOWN_GOOD_URL);
	} catch (error) {
		throw new BrowserInstallError(`cannot reach the Chrome for Testing list: ${errorText(error)}`);
	}
	if (!answer.ok)
		throw new BrowserInstallError(`the Chrome for Testing list answered HTTP ${answer.status}`);
	return parseKnownGood(await answer.json(), platform, channel);
}

async function download(deps: InstallDeps, url: string, file: string): Promise<void> {
	let answer: Response;
	try {
		answer = await deps.fetch(url);
	} catch (error) {
		throw new BrowserInstallError(`cannot download ${url}: ${errorText(error)}`);
	}
	if (!answer.ok || !answer.body)
		throw new BrowserInstallError(`downloading ${url} answered HTTP ${answer.status}`);
	const body = Readable.fromWeb(answer.body as unknown as NodeReadableStream<Uint8Array>);
	await pipeline(body, createWriteStream(file, { mode: 0o600 }));
}

/**
 * Makes sure `<home>/browser/<version>/` holds the build: downloads and extracts it through a staging folder that
 * is renamed into place, so a failed or interrupted install leaves nothing half made. Answers the executable.
 */
async function ensureVersion(
	state: string,
	deps: InstallDeps,
	platform: CftPlatform,
	known: KnownGood,
): Promise<{ path: string; downloaded: boolean }> {
	const root = browserDir(state);
	const dir = join(root, known.version);
	const relativeExe = executableIn(platform);
	const path = zipPath(dir, relativeExe);
	if (existsSync(path)) return { path, downloaded: false };
	await mkdir(root, { recursive: true, mode: 0o700 });
	const tag = `${known.version}-${process.pid}-${Date.now()}`;
	const zip = join(root, `.download-${tag}.zip`);
	const staging = join(root, `.staging-${tag}`);
	try {
		deps.log(`glasstab: downloading Chrome for Testing ${known.version} (${platform})`);
		await download(deps, known.url, zip);
		deps.log(`glasstab: extracting Chrome for Testing ${known.version}`);
		await deps.extract(zip, staging);
		const staged = zipPath(staging, relativeExe);
		if (!existsSync(staged))
			throw new BrowserInstallError(
				`the Chrome for Testing archive has no ${relativeExe}; the download may be damaged`,
			);
		await chmod(staged, 0o755);
		await rm(dir, { recursive: true, force: true });
		renameSync(staging, dir);
	} finally {
		rmSync(zip, { force: true });
		rmSync(staging, { recursive: true, force: true });
	}
	return { path, downloaded: true };
}

export interface InstallOptions {
	deps?: Partial<InstallDeps>;
	channel?: CftChannel;
	/** Download the newest build even when a managed one is already installed. */
	force?: boolean;
}

export interface InstallResult {
	version: string;
	path: string;
	platform: CftPlatform;
	/** The build was downloaded by this call. */
	downloaded: boolean;
	/** `current.json` now names another build than before. */
	switched: boolean;
	previous: string | null;
	acceptedFrom: Array<string>;
}

function depsOf(options: InstallOptions): InstallDeps {
	return { ...defaultInstallDeps(), ...options.deps };
}

/**
 * Installs the newest Chrome for Testing build when no managed build is installed (or `force`), and makes it
 * current. A managed build already installed is kept as it is, with no network access: moving to a newer one is
 * `upgradeBrowser`'s job, because it changes the build that opens existing profiles.
 */
export async function installBrowser(
	state: string,
	options: InstallOptions = {},
): Promise<InstallResult> {
	const deps = depsOf(options);
	const platform = cftPlatform(deps.platform, deps.arch);
	const managed = managedChrome(state);
	if (managed && !options.force)
		return {
			version: managed.version,
			path: managed.path,
			platform: managed.platform,
			downloaded: false,
			switched: false,
			previous: managed.version,
			acceptedFrom: managed.acceptedFrom,
		};
	if (managed && options.force) return upgradeBrowser(state, options);
	const known = await latest(deps, platform, options.channel ?? "Stable");
	const { path, downloaded } = await ensureVersion(state, deps, platform, known);
	const record: CurrentRecord = {
		version: known.version,
		platform,
		executable: executableIn(platform),
		installedAt: deps.now().toISOString(),
		acceptedFrom: [],
	};
	await writeCurrent(state, record);
	return {
		version: known.version,
		path,
		platform,
		downloaded,
		switched: true,
		previous: null,
		acceptedFrom: [],
	};
}

export interface UpgradeOptions extends InstallOptions {
	/**
	 * The `Last Version` of each existing profile (chrome.ts `profileVersions`). Each one older than the new build is
	 * recorded as accepted: running `upgradeBrowser` is the explicit consent to move those profiles forward.
	 */
	profileVersions?: Array<string>;
}

/**
 * Moves the managed build to the newest Chrome for Testing build. The previous build and every existing profile's
 * older `Last Version` are recorded in `acceptedFrom`, so those profiles may open with the new build. Older builds
 * stay on disk. Already newest: nothing changes.
 */
export async function upgradeBrowser(
	state: string,
	options: UpgradeOptions = {},
): Promise<InstallResult> {
	const deps = depsOf(options);
	const platform = cftPlatform(deps.platform, deps.arch);
	const before = readCurrent(state);
	const known = await latest(deps, platform, options.channel ?? "Stable");
	const { path, downloaded } = await ensureVersion(state, deps, platform, known);
	const candidates = [
		...(before ? [before.version] : []),
		...(before?.version === known.version ? before.acceptedFrom : []),
		...(options.profileVersions ?? []),
	];
	const acceptedFrom = [
		...new Set(
			candidates.filter(function older(v) {
				return VERSION.test(v) && compareVersions(v, known.version) < 0;
			}),
		),
	].sort(compareVersions);
	const record: CurrentRecord = {
		version: known.version,
		platform,
		executable: executableIn(platform),
		installedAt:
			before?.version === known.version && before.installedAt
				? before.installedAt
				: deps.now().toISOString(),
		acceptedFrom,
	};
	await writeCurrent(state, record);
	return {
		version: known.version,
		path,
		platform,
		downloaded,
		switched: before?.version !== known.version,
		previous: before?.version ?? null,
		acceptedFrom,
	};
}
