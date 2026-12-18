// The Chrome the tabs run in: Chrome for Testing, headful by default, one per profile folder. It is started
// detached (`detached: true`, `stdio: "ignore"`, `unref()`), so it outlives the daemon: a daemon that restarts
// (`glasstab restart`) attaches to it again and the tabs keep their pages.
//
// Which Chrome, in order: an explicit `--chrome` or `GLASSTAB_CHROME`; the GlassTab-managed Chrome for Testing
// (`<home>/browser/current.json`, browserInstall.ts); the newest Chromium in Playwright's browser cache; and, when
// allowed, a fresh Chrome for Testing install.
//
// The `Last Version` guard: a profile's cookies are written by the build that last opened it, and a different
// build may drop them all. Before Chrome starts on a profile, the build's version is checked against the
// profile's `Last Version` file. A profile last opened by another build is refused, with the way forward: run
// `glasstab upgrade-browser` (which records the consent), or pass `allowUpgrade` when upgrading explicitly. A
// newer profile is never opened by an older build. Only one Chrome ever runs on a profile folder.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorText } from "../domain/browser.js";
import { compareVersions, type InstallResult, managedChrome } from "./browserInstall.js";
import { Cdp, CdpError } from "./cdp.js";
import type { Env } from "./state.js";

/**
 * Chrome cannot be found, started or taken. `permanent`: a retry would be refused the same way (no build, a build
 * that does not match the profile, a binary that cannot be run). Otherwise it depends on timing.
 */
export class ChromeRefused extends Error {
	constructor(
		message: string,
		readonly permanent: boolean,
	) {
		super(message);
		this.name = "ChromeRefused";
	}
}

// Finding Chrome -----------------------------------------------------------------------------------------------

export type ChromeSource = "explicit" | "managed" | "playwright" | "installed";

export interface FoundChrome {
	path: string;
	source: ChromeSource;
	/** Profile versions this build may move forward from without `allowUpgrade` (managed builds only). */
	acceptedFrom: Array<string>;
}

/** Playwright's browser cache folders to look in, in order: `PLAYWRIGHT_BROWSERS_PATH`, then the default. */
export function playwrightCacheDirs(
	env: Env,
	home: string = homedir(),
	platform: NodeJS.Platform = process.platform,
): Array<string> {
	const dirs: Array<string> = [];
	const override = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
	// "0" means "inside node_modules": not a shared cache.
	if (override && override !== "0") dirs.push(override);
	if (platform === "darwin") dirs.push(join(home, "Library", "Caches", "ms-playwright"));
	else if (platform === "linux")
		dirs.push(join(env.XDG_CACHE_HOME?.trim() || join(home, ".cache"), "ms-playwright"));
	return dirs;
}

/** Where a Playwright `chromium-<revision>` folder keeps its browser, newest layouts first. */
export function playwrightExecutables(platform: NodeJS.Platform = process.platform): Array<string> {
	const cft = "Google Chrome for Testing";
	if (platform === "darwin")
		return [
			`chrome-mac-arm64/${cft}.app/Contents/MacOS/${cft}`,
			`chrome-mac-x64/${cft}.app/Contents/MacOS/${cft}`,
			`chrome-mac/${cft}.app/Contents/MacOS/${cft}`,
			"chrome-mac/Chromium.app/Contents/MacOS/Chromium",
		];
	if (platform === "linux") return ["chrome-linux64/chrome", "chrome-linux/chrome"];
	return [];
}

/**
 * The newest headful Chromium in Playwright's cache folders: `chromium-<revision>` (not the headless shell),
 * highest revision first. Null: none.
 */
export function playwrightChrome(
	dirs: Array<string>,
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
	list: (dir: string) => Array<string> = readdirSync,
): string | null {
	for (const dir of dirs) {
		let names: Array<string> = [];
		try {
			names = list(dir);
		} catch {
			continue;
		}
		const revisions = names
			.map(function revision(name) {
				const match = /^chromium-(\d+)$/.exec(name);
				return match ? { name, n: Number(match[1]) } : null;
			})
			.filter(function present(x): x is { name: string; n: number } {
				return x !== null;
			})
			.sort(function newestFirst(a, b) {
				return b.n - a.n;
			});
		for (const { name } of revisions)
			for (const exe of playwrightExecutables(platform)) {
				const path = join(dir, name, ...exe.split("/"));
				if (exists(path)) return path;
			}
	}
	return null;
}

export interface FindChromeOptions {
	state: string;
	env?: Env;
	/** `--chrome`: wins over `GLASSTAB_CHROME`. */
	explicit?: string;
	home?: string;
	platform?: NodeJS.Platform;
	/** Install Chrome for Testing when nothing else is found. */
	autoInstall?: boolean;
	/** The installer (browserInstall.ts `installBrowser`), injected so tests run offline. */
	install?: () => Promise<InstallResult>;
	exists?: (path: string) => boolean;
	list?: (dir: string) => Array<string>;
	log?: (line: string) => void;
}

/**
 * The Chrome to start, in order: explicit, managed, Playwright's cache, then a fresh install when `autoInstall`.
 * An explicit path that is not there is an error, never passed over.
 */
export async function findChrome(options: FindChromeOptions): Promise<FoundChrome> {
	const env = options.env ?? process.env;
	const exists = options.exists ?? existsSync;
	const explicit = options.explicit?.trim() || env.GLASSTAB_CHROME?.trim();
	if (explicit) {
		if (!exists(explicit))
			throw new ChromeRefused(
				`no Chrome at ${explicit} (from ${options.explicit?.trim() ? "--chrome" : "GLASSTAB_CHROME"})`,
				true,
			);
		return { path: explicit, source: "explicit", acceptedFrom: [] };
	}
	const managed = managedChrome(options.state, exists);
	if (managed) return { path: managed.path, source: "managed", acceptedFrom: managed.acceptedFrom };
	const platform = options.platform ?? process.platform;
	const cached = playwrightChrome(
		playwrightCacheDirs(env, options.home, platform),
		platform,
		exists,
		options.list,
	);
	if (cached) return { path: cached, source: "playwright", acceptedFrom: [] };
	if (options.autoInstall && options.install) {
		options.log?.("glasstab: no Chrome found; installing Chrome for Testing");
		const installed = await options.install();
		return { path: installed.path, source: "installed", acceptedFrom: installed.acceptedFrom };
	}
	throw new ChromeRefused(
		"no Chrome found: run `glasstab install-browser`, pass --chrome, or set GLASSTAB_CHROME",
		true,
	);
}

// Versions -----------------------------------------------------------------------------------------------------

/** The version in `--version`'s answer ("Google Chrome for Testing 131.0.6778.85"). Pure. */
export function parseVersion(text: string): string | null {
	return /(\d+\.\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null;
}

/** An error from starting a program that a retry cannot fix: it is not there, or may not be run. Pure. */
export function isPermanentSpawnError(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	return code === "ENOENT" || code === "EACCES";
}

/** The build's version, from `chrome --version`. */
export function chromeVersion(chrome: string): string {
	const answer = spawnSync(chrome, ["--version"], { encoding: "utf8", timeout: 15_000 });
	const version = parseVersion(answer.stdout ?? "");
	if (!version)
		throw new ChromeRefused(
			`${chrome} --version said no version: ${answer.error?.message ?? answer.stderr ?? ""}`.trim(),
			isPermanentSpawnError(answer.error),
		);
	return version;
}

/** The version the profile was last opened with, if it was. */
export function profileVersion(profile: string): string | null {
	try {
		return parseVersion(readFileSync(join(profile, "Last Version"), "utf8"));
	} catch {
		return null;
	}
}

export interface VersionCheck {
	/** The version of the Chrome about to start. */
	version: string;
	/** The profile's `Last Version`, or null for a new profile. */
	profileVersion: string | null;
	profile: string;
	/** An explicit upgrade: the profile may move forward to `version`. */
	allowUpgrade?: boolean;
	/** Profile versions an earlier `glasstab upgrade-browser` accepted for this build. */
	acceptedFrom?: ReadonlyArray<string>;
}

/** Why `version` may not open the profile, or null when it may. Pure. */
export function versionProblem(check: VersionCheck): string | null {
	const last = check.profileVersion;
	if (last === null || last === check.version) return null;
	if (compareVersions(last, check.version) > 0)
		return (
			`the profile ${check.profile} was last opened by Chrome ${last}, newer than ${check.version}. ` +
			"An older Chrome can lose the profile's cookies and data, so GlassTab will not open it. " +
			`Point --chrome (or GLASSTAB_CHROME) at Chrome ${last} or newer, or run \`glasstab upgrade-browser\`.`
		);
	if (check.allowUpgrade || check.acceptedFrom?.includes(last)) return null;
	return (
		`the profile ${check.profile} was last opened by Chrome ${last}, and this Chrome is ${check.version}. ` +
		"Opening it with another build can drop every cookie, so GlassTab refused. " +
		"Run `glasstab upgrade-browser` to move your profiles to the new build on purpose, " +
		`or point --chrome (or GLASSTAB_CHROME) at Chrome ${last}.`
	);
}

// Launching ----------------------------------------------------------------------------------------------------

export interface LaunchOptions {
	headless?: boolean;
	platform?: NodeJS.Platform;
	/** Extra flags, after GlassTab's own. */
	extraArgs?: ReadonlyArray<string>;
}

/** The launch flags. The cookie-preservation flags must stay: a profile's cookies are written with them. */
export function launchArgs(profile: string, options: LaunchOptions = {}): Array<string> {
	const platform = options.platform ?? process.platform;
	return [
		`--user-data-dir=${profile}`,
		"--remote-debugging-port=0",
		"--remote-debugging-address=127.0.0.1",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-timer-throttling",
		"--disable-renderer-backgrounding",
		"--disable-backgrounding-occluded-windows",
		"--disable-blink-features=AutomationControlled",
		"--disable-features=Translate,MediaRouter",
		"--hide-crash-restore-bubble",
		// Keep cookies readable across restarts: a plain password store, never the OS keychain or keyring.
		"--password-store=basic",
		...(platform === "darwin" ? ["--use-mock-keychain"] : []),
		...(options.headless ? ["--headless=new"] : []),
		...(options.extraArgs ?? []),
		"about:blank",
	];
}

/** Where the browser on `profile` listens, if it has said so: its port and its browser socket. */
export function activePort(profile: string): { port: number; url: string } | null {
	let text: string;
	try {
		text = readFileSync(join(profile, "DevToolsActivePort"), "utf8");
	} catch {
		return null;
	}
	const [first, path] = text.trim().split("\n");
	const port = Number(first);
	if (!Number.isInteger(port) || port <= 0 || port > 65535 || !path?.startsWith("/devtools/"))
		return null;
	return { port, url: `ws://127.0.0.1:${port}${path.trim()}` };
}

/** The processes listed by `ps` whose command line has `--user-data-dir=<profile>`: pid and arguments. Pure. */
export function profileProcesses(
	psOutput: string,
	profile: string,
	self: number = process.pid,
): Array<{ pid: number; args: string }> {
	const flag = `--user-data-dir=${profile}`;
	const out: Array<{ pid: number; args: string }> = [];
	for (const line of psOutput.split("\n")) {
		const match = /^\s*(\d+) (.*)$/.exec(line);
		if (!match?.[2] || !` ${match[2]} `.includes(` ${flag} `)) continue;
		const pid = Number(match[1]);
		if (pid !== self) out.push({ pid, args: match[2] });
	}
	return out;
}

function psOutput(): string {
	return spawnSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" }).stdout ?? "";
}

/** The processes running a browser on `profile`: the browser and its helpers. */
export function browserPids(profile: string): Array<number> {
	return profileProcesses(psOutput(), profile).map(function pidOf(p) {
		return p.pid;
	});
}

/** The browser's own process on `profile` (not a renderer or helper), if one runs. */
export function mainBrowserPid(profile: string): number | null {
	const main = profileProcesses(psOutput(), profile).find(function isMain(p) {
		return !/\s--type=/.test(` ${p.args}`);
	});
	return main?.pid ?? null;
}

/** Ends every process on `profile` now: for tests, which never leave a Chrome behind. */
export function killChrome(profile: string, signal: NodeJS.Signals = "SIGKILL"): void {
	for (const pid of browserPids(profile))
		try {
			process.kill(pid, signal);
		} catch {}
}

/** The daemon's environment as Chrome gets it: without GlassTab's own settings. */
export function chromeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env))
		if (!key.startsWith("GLASSTAB_")) out[key] = value;
	return out;
}

export interface RunningChrome {
	cdp: Cdp;
	/** The debugging port on 127.0.0.1. */
	port: number;
	/** Started here, rather than found running. */
	launched: boolean;
	/** The build's version, when started here. */
	version?: string;
}

/** The browser running on the profile, if its port answers. */
export async function attachChrome(profile: string): Promise<RunningChrome | null> {
	const active = activePort(profile);
	if (!active) return null;
	const cdp = await Cdp.connect(active.url, 2000).catch(function none() {
		return null;
	});
	return cdp ? { cdp, port: active.port, launched: false } : null;
}

export interface ChromeOptions extends LaunchOptions {
	chrome: string;
	profile: string;
	/** Allow a profile last opened by an older build to move forward to this one. */
	allowUpgrade?: boolean;
	/** Profile versions an earlier `glasstab upgrade-browser` accepted (FoundChrome `acceptedFrom`). */
	acceptedFrom?: ReadonlyArray<string>;
	log?: (line: string) => void;
	/** How long to wait for Chrome's debugging port. Default 15 s. */
	startMs?: number;
	/** For tests: what `--version` says, and how processes are listed. */
	version?: (chrome: string) => string;
	pids?: (profile: string) => Array<number>;
	spawnChrome?: (chrome: string, args: Array<string>) => ChildProcess;
}

function spawnDetached(chrome: string, args: Array<string>): ChildProcess {
	const child = spawn(chrome, args, {
		detached: true,
		stdio: "ignore",
		env: chromeEnv(process.env),
	});
	child.unref();
	return child;
}

function sleep(ms: number): Promise<void> {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

/**
 * The browser for the profile: the one running on it, or a new one, started detached so it outlives the daemon.
 * Refuses when the build does not match the profile's `Last Version`, and when a Chrome runs on the profile
 * without a debugging port GlassTab can reach: never a second Chrome on one profile.
 */
export async function startChrome(options: ChromeOptions): Promise<RunningChrome> {
	const log = options.log ?? console.error;
	const running = await attachChrome(options.profile);
	if (running) {
		log(`chrome: attached to the browser on ${options.profile} (port ${running.port})`);
		return running;
	}
	const others = (options.pids ?? browserPids)(options.profile);
	if (others.length > 0)
		throw new ChromeRefused(
			`a Chrome runs on ${options.profile} (pid ${others.join(", ")}) without a debugging port GlassTab can reach; quit it first`,
			false,
		);
	const version = (options.version ?? chromeVersion)(options.chrome);
	const problem = versionProblem({
		version,
		profileVersion: profileVersion(options.profile),
		profile: options.profile,
		...(options.allowUpgrade ? { allowUpgrade: true } : {}),
		...(options.acceptedFrom ? { acceptedFrom: options.acceptedFrom } : {}),
	});
	if (problem) throw new ChromeRefused(problem, true);
	await mkdir(options.profile, { recursive: true, mode: 0o700 });
	// A port file from a browser that is gone would be read as this one's.
	rmSync(join(options.profile, "DevToolsActivePort"), { force: true });
	const child = (options.spawnChrome ?? spawnDetached)(
		options.chrome,
		launchArgs(options.profile, options),
	);
	let failed: Error | null = null;
	child.once("error", function spawnFailed(error) {
		failed = error;
	});
	const end = Date.now() + (options.startMs ?? 15_000);
	while (Date.now() < end) {
		const error = failed as Error | null;
		if (error)
			throw new ChromeRefused(
				`cannot start Chrome: ${error.message}`,
				isPermanentSpawnError(error),
			);
		const active = activePort(options.profile);
		if (active) {
			const cdp = await Cdp.connect(active.url).catch(function none() {
				return null;
			});
			if (cdp) {
				log(`chrome: started Chrome ${version} (pid ${child.pid}, port ${active.port})`);
				return { cdp, port: active.port, launched: true, version };
			}
		}
		if (child.exitCode !== null)
			throw new ChromeRefused(`Chrome exited (${child.exitCode})`, false);
		await sleep(100);
	}
	try {
		if (child.pid) process.kill(child.pid, "SIGTERM");
	} catch {}
	throw new CdpError(`Chrome did not start in ${Math.round((options.startMs ?? 15_000) / 1000)} s`);
}

/** Quits the browser (`Browser.close`) and waits until no process is left on its profile. */
export async function closeChrome(
	cdp: Cdp,
	profile: string,
	timeoutMs = 15_000,
	pids: (profile: string) => Array<number> = browserPids,
): Promise<boolean> {
	const gone = new Promise<void>(function wait(done) {
		cdp.onClose(function closed() {
			done();
		});
	});
	await cdp.send("Browser.close").catch(function ignore() {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		gone,
		new Promise<void>(function wait(done) {
			timer = setTimeout(done, timeoutMs);
		}),
	]);
	clearTimeout(timer);
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (pids(profile).length === 0) return true;
		await sleep(100);
	}
	return pids(profile).length === 0;
}

/** A short description of a launch failure, for logs. */
export function describeChromeError(error: unknown): string {
	if (error instanceof ChromeRefused)
		return `${error.message}${error.permanent ? "" : " (may pass on retry)"}`;
	return errorText(error);
}
