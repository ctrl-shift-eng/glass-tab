import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { installBrowser } from "./browserInstall.js";
import {
	activePort,
	ChromeRefused,
	chromeEnv,
	chromeVersion,
	findChrome,
	isPermanentSpawnError,
	launchArgs,
	parseVersion,
	playwrightCacheDirs,
	playwrightChrome,
	profileProcesses,
	profileVersion,
	startChrome,
	versionProblem,
} from "./chrome.js";
import { makeZip, tempDir } from "./fakes.test.js";
import { extractZip } from "./zip.js";

const root = tempDir("chrome");
after(root.done);
let n = 0;

function fresh(name: string): string {
	const dir = join(root.dir, `${name}-${++n}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function file(path: string, content = "x", mode = 0o755): string {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, { mode });
	return path;
}

describe("Chrome discovery", () => {
	it("lists Playwright cache folders: the override first, then the platform default", () => {
		assert.deepEqual(playwrightCacheDirs({}, "/h", "darwin"), ["/h/Library/Caches/ms-playwright"]);
		assert.deepEqual(playwrightCacheDirs({}, "/h", "linux"), ["/h/.cache/ms-playwright"]);
		assert.deepEqual(playwrightCacheDirs({ XDG_CACHE_HOME: "/xdg" }, "/h", "linux"), [
			"/xdg/ms-playwright",
		]);
		assert.deepEqual(playwrightCacheDirs({ PLAYWRIGHT_BROWSERS_PATH: "/pw" }, "/h", "linux"), [
			"/pw",
			"/h/.cache/ms-playwright",
		]);
		assert.deepEqual(playwrightCacheDirs({ PLAYWRIGHT_BROWSERS_PATH: "0" }, "/h", "linux"), [
			"/h/.cache/ms-playwright",
		]);
	});

	it("picks the newest headful Chromium in Playwright's cache", () => {
		const cache = fresh("pw");
		file(join(cache, "chromium-1100", "chrome-linux", "chrome"));
		file(join(cache, "chromium-1200", "chrome-linux64", "chrome"));
		file(join(cache, "chromium_headless_shell-1300", "chrome-linux", "headless_shell"));
		mkdirSync(join(cache, "chromium-1250"), { recursive: true });
		assert.equal(
			playwrightChrome([join(cache, "missing"), cache], "linux"),
			join(cache, "chromium-1200", "chrome-linux64", "chrome"),
		);
		const mac = fresh("pw-mac");
		const app = "Google Chrome for Testing";
		file(join(mac, "chromium-1200", "chrome-mac-arm64", `${app}.app`, "Contents", "MacOS", app));
		assert.match(playwrightChrome([mac], "darwin") ?? "", /chromium-1200\/chrome-mac-arm64/);
		assert.equal(playwrightChrome([fresh("empty")], "linux"), null);
	});

	it("finds Chrome in order: explicit, managed, Playwright, then an install", async () => {
		const state = fresh("state");
		const home = fresh("home");
		const explicit = file(join(fresh("explicit"), "chrome"));
		const cache = join(home, ".cache", "ms-playwright");
		const cached = file(join(cache, "chromium-1200", "chrome-linux64", "chrome"));
		const base = { state, home, platform: "linux" as const };

		const byFlag = await findChrome({ ...base, env: { GLASSTAB_CHROME: cached }, explicit });
		assert.deepEqual([byFlag.source, byFlag.path], ["explicit", explicit]);
		const byEnv = await findChrome({ ...base, env: { GLASSTAB_CHROME: explicit } });
		assert.deepEqual([byEnv.source, byEnv.path], ["explicit", explicit]);

		const byCache = await findChrome({ ...base, env: {} });
		assert.deepEqual([byCache.source, byCache.path], ["playwright", cached]);

		const exe = "chrome-linux64/chrome";
		await installBrowser(state, {
			deps: {
				platform: "linux",
				arch: "x64",
				log: () => {},
				async fetch(url: string) {
					if (url.endsWith(".json"))
						return Response.json({
							channels: {
								Stable: {
									version: "131.0.6778.85",
									downloads: {
										chrome: [{ platform: "linux64", url: "https://dl.example.com/c.zip" }],
									},
								},
							},
						});
					return new Response(
						new Uint8Array(makeZip([{ name: exe, data: "#!/bin/sh\n", mode: 0o100755 }])),
					);
				},
				async extract(zip, dest) {
					extractZip(zip, dest);
				},
			},
		});
		const byManaged = await findChrome({ ...base, env: {} });
		assert.equal(byManaged.source, "managed");
		assert.equal(
			byManaged.path,
			join(state, "browser", "131.0.6778.85", "chrome-linux64", "chrome"),
		);
	});

	it("installs when nothing is found and auto-install is on; refuses otherwise", async () => {
		const state = fresh("state");
		const home = fresh("home");
		const installed = file(join(fresh("installed"), "chrome"));
		let installs = 0;
		const found = await findChrome({
			state,
			home,
			platform: "linux",
			env: {},
			autoInstall: true,
			async install() {
				installs++;
				return {
					version: "131.0.6778.85",
					path: installed,
					platform: "linux64",
					downloaded: true,
					switched: true,
					previous: null,
					acceptedFrom: [],
				};
			},
		});
		assert.deepEqual([found.source, found.path, installs], ["installed", installed, 1]);
		await assert.rejects(
			findChrome({ state, home, platform: "linux", env: {} }),
			(error: unknown) => {
				assert.ok(error instanceof ChromeRefused);
				assert.ok(error.permanent);
				assert.match(error.message, /glasstab install-browser/);
				return true;
			},
		);
	});

	it("never passes over an explicit Chrome that is not there", async () => {
		await assert.rejects(
			findChrome({ state: fresh("state"), env: { GLASSTAB_CHROME: join(root.dir, "nope") } }),
			/no Chrome at .* \(from GLASSTAB_CHROME\)/,
		);
	});
});

describe("Chrome versions and the Last Version guard", () => {
	it("reads versions", () => {
		assert.equal(parseVersion("Google Chrome for Testing 131.0.6778.85 \n"), "131.0.6778.85");
		assert.equal(parseVersion("Chromium 130.0.6723.58 snap"), "130.0.6723.58");
		assert.equal(parseVersion("nothing"), null);
	});

	it("asks the binary for its version", () => {
		const bin = file(
			join(fresh("bin"), "chrome"),
			'#!/bin/sh\necho "Google Chrome for Testing 131.0.6778.85"\n',
		);
		assert.equal(chromeVersion(bin), "131.0.6778.85");
		assert.throws(
			() => chromeVersion(join(root.dir, "missing-chrome")),
			(error: unknown) => {
				assert.ok(error instanceof ChromeRefused);
				assert.ok(error.permanent);
				return true;
			},
		);
		assert.ok(isPermanentSpawnError({ code: "ENOENT" }));
		assert.ok(!isPermanentSpawnError({ code: "ETIMEDOUT" }));
	});

	it("reads a profile's Last Version", () => {
		const profile = fresh("profile");
		assert.equal(profileVersion(profile), null);
		writeFileSync(join(profile, "Last Version"), "130.0.6723.58");
		assert.equal(profileVersion(profile), "130.0.6723.58");
	});

	it("lets a new profile or the same build through", () => {
		assert.equal(
			versionProblem({ version: "131.0.1.1", profileVersion: null, profile: "p" }),
			null,
		);
		assert.equal(
			versionProblem({ version: "131.0.1.1", profileVersion: "131.0.1.1", profile: "p" }),
			null,
		);
	});

	it("refuses another build with the way forward", () => {
		const problem = versionProblem({
			version: "131.0.1.1",
			profileVersion: "130.0.1.1",
			profile: "p",
		});
		assert.match(problem ?? "", /glasstab upgrade-browser/);
		assert.match(problem ?? "", /drop every cookie/);
	});

	it("allows an explicit upgrade, or one an earlier upgrade-browser accepted", () => {
		const check = { version: "131.0.1.1", profileVersion: "130.0.1.1", profile: "p" };
		assert.equal(versionProblem({ ...check, allowUpgrade: true }), null);
		assert.equal(versionProblem({ ...check, acceptedFrom: ["130.0.1.1"] }), null);
		assert.notEqual(versionProblem({ ...check, acceptedFrom: ["129.0.1.1"] }), null);
	});

	it("never opens a newer profile with an older build, even when upgrading", () => {
		const problem = versionProblem({
			version: "130.0.1.1",
			profileVersion: "131.0.1.1",
			profile: "p",
			allowUpgrade: true,
		});
		assert.match(problem ?? "", /newer than 130\.0\.1\.1/);
	});
});

class FakeChild extends EventEmitter {
	exitCode: number | null = null;
	pid = 4242;
}

describe("startChrome", () => {
	it("refuses a profile last opened by another build, before anything starts", async () => {
		const profile = fresh("profile");
		writeFileSync(join(profile, "Last Version"), "130.0.6723.58");
		let spawned = 0;
		await assert.rejects(
			startChrome({
				chrome: "/unused/chrome",
				profile,
				version: () => "131.0.6778.85",
				pids: () => [],
				spawnChrome: () => {
					spawned++;
					return new FakeChild() as unknown as ChildProcess;
				},
				log: () => {},
			}),
			(error: unknown) => {
				assert.ok(error instanceof ChromeRefused);
				assert.ok(error.permanent);
				assert.match(error.message, /upgrade-browser/);
				return true;
			},
		);
		assert.equal(spawned, 0);
	});

	it("starts detached when the upgrade is explicit, and reports a Chrome that exits", async () => {
		const profile = fresh("profile");
		writeFileSync(join(profile, "Last Version"), "130.0.6723.58");
		writeFileSync(join(profile, "DevToolsActivePort"), "1\n/devtools/browser/stale\n");
		let args: Array<string> = [];
		await assert.rejects(
			startChrome({
				chrome: "/unused/chrome",
				profile,
				allowUpgrade: true,
				platform: "darwin",
				version: () => "131.0.6778.85",
				pids: () => [],
				spawnChrome: (_chrome, given) => {
					args = given;
					const child = new FakeChild();
					child.exitCode = 21;
					return child as unknown as ChildProcess;
				},
				log: () => {},
			}),
			/Chrome exited \(21\)/,
		);
		assert.ok(args.includes(`--user-data-dir=${profile}`));
		assert.ok(args.includes("--use-mock-keychain"));
		// A stale port file is never read as the new Chrome's.
		assert.ok(!existsSync(join(profile, "DevToolsActivePort")));
	});

	it("refuses a second Chrome on a profile another Chrome holds", async () => {
		await assert.rejects(
			startChrome({
				chrome: "/unused/chrome",
				profile: fresh("profile"),
				version: () => "131.0.6778.85",
				pids: () => [111, 112],
				log: () => {},
			}),
			/pid 111, 112/,
		);
	});

	it("says why a Chrome cannot be spawned", async () => {
		await assert.rejects(
			startChrome({
				chrome: "/unused/chrome",
				profile: fresh("profile"),
				version: () => "131.0.6778.85",
				pids: () => [],
				spawnChrome: () => {
					const child = new FakeChild();
					queueMicrotask(() =>
						child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })),
					);
					return child as unknown as ChildProcess;
				},
				log: () => {},
			}),
			(error: unknown) => error instanceof ChromeRefused && error.permanent,
		);
	});
});

describe("launch flags and processes", () => {
	it("keeps the cookie flags, with the macOS keychain flag on macOS only", () => {
		const mac = launchArgs("/p", { platform: "darwin" });
		const linux = launchArgs("/p", { platform: "linux", headless: true, extraArgs: ["--lang=en"] });
		for (const args of [mac, linux]) {
			assert.ok(args.includes("--user-data-dir=/p"));
			assert.ok(args.includes("--remote-debugging-port=0"));
			assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
			assert.ok(args.includes("--password-store=basic"));
			assert.equal(args.at(-1), "about:blank");
		}
		assert.ok(mac.includes("--use-mock-keychain"));
		assert.ok(!mac.includes("--headless=new"));
		assert.ok(!linux.includes("--use-mock-keychain"));
		assert.ok(linux.includes("--headless=new"));
		assert.ok(linux.includes("--lang=en"));
	});

	it("reads DevToolsActivePort", () => {
		const profile = fresh("profile");
		assert.equal(activePort(profile), null);
		writeFileSync(join(profile, "DevToolsActivePort"), "9333\n/devtools/browser/abc\n");
		assert.deepEqual(activePort(profile), {
			port: 9333,
			url: "ws://127.0.0.1:9333/devtools/browser/abc",
		});
		writeFileSync(join(profile, "DevToolsActivePort"), "99999\n/devtools/browser/abc\n");
		assert.equal(activePort(profile), null);
	});

	it("finds a profile's processes in ps output, exactly", () => {
		const ps = [
			"  101 /opt/chrome --user-data-dir=/p/chrome --remote-debugging-port=0",
			"  102 /opt/chrome --type=renderer --user-data-dir=/p/chrome",
			"  103 /opt/chrome --user-data-dir=/p/chrome-other",
			"  104 node daemon --user-data-dir=/p/chrome",
		].join("\n");
		assert.deepEqual(
			profileProcesses(ps, "/p/chrome", 104).map((p) => p.pid),
			[101, 102],
		);
	});

	it("gives Chrome the environment without GlassTab's own settings", () => {
		const env = chromeEnv({ PATH: "/bin", GLASSTAB_HOME: "/g", GLASSTAB_CHROME: "/c", LANG: "C" });
		assert.deepEqual(env, { PATH: "/bin", LANG: "C" });
	});
});
