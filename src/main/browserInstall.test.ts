import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	BrowserInstallError,
	type CftPlatform,
	cftPlatform,
	compareVersions,
	currentFile,
	executableIn,
	type InstallDeps,
	installBrowser,
	installedVersions,
	KNOWN_GOOD_URL,
	managedChrome,
	parseCurrent,
	parseKnownGood,
	readCurrent,
	upgradeBrowser,
} from "./browserInstall.js";
import { makeZip, tempDir } from "./fakes.test.js";
import { extractZip } from "./zip.js";

const root = tempDir("install");
after(root.done);
let n = 0;

function stateDir(): string {
	return join(root.dir, `state-${++n}`);
}

function knownGood(version: string, platform: CftPlatform = "linux64"): object {
	return {
		timestamp: "2026-12-01T00:00:00.000Z",
		channels: {
			Stable: {
				channel: "Stable",
				version,
				revision: "1",
				downloads: {
					chrome: [
						{
							platform,
							url: `https://storage.example.com/${version}/${platform}/chrome-${platform}.zip`,
						},
						{ platform: "win64", url: "https://storage.example.com/win64.zip" },
					],
				},
			},
		},
	};
}

/** Install deps that serve a fake list and a fake archive, and count network calls. */
function offline(version: string, platform: CftPlatform = "linux64") {
	const calls: Array<string> = [];
	const exe = executableIn(platform);
	const deps: Partial<InstallDeps> = {
		platform: platform === "linux64" ? "linux" : "darwin",
		arch: platform === "mac-arm64" ? "arm64" : "x64",
		now: () => new Date("2026-12-18T12:00:00.000Z"),
		log: () => {},
		async fetch(url: string) {
			calls.push(url);
			if (url === KNOWN_GOOD_URL) return Response.json(knownGood(version, platform));
			const zip = makeZip([
				{
					name: exe,
					data: `#!/bin/sh\necho "Google Chrome for Testing ${version}"\n`,
					mode: 0o100755,
				},
				{ name: `chrome-${platform}/resources.pak`, data: "pak" },
			]);
			return new Response(new Uint8Array(zip));
		},
		async extract(zip: string, dest: string) {
			extractZip(zip, dest);
		},
	};
	return { calls, deps };
}

describe("Chrome for Testing platforms", () => {
	it("maps Node platforms to Chrome for Testing builds", () => {
		assert.equal(cftPlatform("darwin", "arm64"), "mac-arm64");
		assert.equal(cftPlatform("darwin", "x64"), "mac-x64");
		assert.equal(cftPlatform("linux", "x64"), "linux64");
		assert.throws(() => cftPlatform("linux", "arm64"), BrowserInstallError);
		assert.throws(() => cftPlatform("win32", "x64"), /GLASSTAB_CHROME/);
	});

	it("knows where the executable is in each archive", () => {
		assert.equal(executableIn("linux64"), "chrome-linux64/chrome");
		assert.equal(
			executableIn("mac-arm64"),
			"chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
		);
	});

	it("compares dotted versions", () => {
		assert.ok(compareVersions("120.0.6099.109", "121.0.1.2") < 0);
		assert.ok(compareVersions("121.0.10.0", "121.0.9.0") > 0);
		assert.equal(compareVersions("121.0.1.2", "121.0.1.2"), 0);
	});
});

describe("the known-good list", () => {
	it("finds the download for a platform", () => {
		const known = parseKnownGood(knownGood("131.0.6778.85", "mac-arm64"), "mac-arm64");
		assert.equal(known.version, "131.0.6778.85");
		assert.match(known.url, /mac-arm64/);
	});

	it("refuses a list without the platform, channel or a valid version", () => {
		assert.throws(
			() => parseKnownGood(knownGood("131.0.6778.85", "linux64"), "mac-x64"),
			/no mac-x64/,
		);
		assert.throws(() => parseKnownGood({ channels: {} }, "linux64"), /no Stable channel/);
		assert.throws(() => parseKnownGood(knownGood("latest"), "linux64"), /no valid version/);
		assert.throws(() => parseKnownGood(null, "linux64"), BrowserInstallError);
	});

	it("reads current.json strictly", () => {
		assert.equal(parseCurrent("nope"), null);
		assert.equal(
			parseCurrent(JSON.stringify({ version: "1.2.3.4", platform: "linux64", executable: "../x" })),
			null,
		);
		const ok = parseCurrent(
			JSON.stringify({
				version: "1.2.3.4",
				platform: "linux64",
				executable: "chrome-linux64/chrome",
				acceptedFrom: ["1.0.0.0", "bad"],
			}),
		);
		assert.deepEqual(ok?.acceptedFrom, ["1.0.0.0"]);
	});
});

describe("installBrowser", () => {
	it("downloads, extracts through a staging folder and points current.json at the build", async () => {
		const state = stateDir();
		const { calls, deps } = offline("131.0.6778.85");
		const result = await installBrowser(state, { deps });
		assert.equal(result.version, "131.0.6778.85");
		assert.equal(result.downloaded, true);
		assert.equal(result.switched, true);
		assert.equal(result.previous, null);
		assert.deepEqual(calls.length, 2);
		assert.ok(existsSync(result.path));
		assert.equal(statSync(result.path).mode & 0o111, 0o111);
		assert.equal(result.path, join(state, "browser", "131.0.6778.85", "chrome-linux64", "chrome"));
		const current = readCurrent(state);
		assert.equal(current?.version, "131.0.6778.85");
		assert.equal(current?.executable, "chrome-linux64/chrome");
		assert.equal(current?.installedAt, "2026-12-18T12:00:00.000Z");
		assert.equal(statSync(currentFile(state)).mode & 0o777, 0o600);
		assert.deepEqual(installedVersions(state), ["131.0.6778.85"]);
		const managed = managedChrome(state);
		assert.equal(managed?.path, result.path);
	});

	it("keeps an installed build without touching the network", async () => {
		const state = stateDir();
		await installBrowser(state, { deps: offline("131.0.6778.85").deps });
		const second = offline("132.0.1.1");
		const result = await installBrowser(state, { deps: second.deps });
		assert.equal(result.version, "131.0.6778.85");
		assert.equal(result.downloaded, false);
		assert.equal(result.switched, false);
		assert.deepEqual(second.calls, []);
	});

	it("installs for macOS builds too", async () => {
		const state = stateDir();
		const result = await installBrowser(state, {
			deps: offline("131.0.6778.85", "mac-arm64").deps,
		});
		assert.match(
			result.path,
			/Google Chrome for Testing\.app\/Contents\/MacOS\/Google Chrome for Testing$/,
		);
		assert.equal(result.platform, "mac-arm64");
	});

	it("leaves nothing half made when the archive lacks the browser", async () => {
		const state = stateDir();
		const { deps } = offline("131.0.6778.85");
		deps.fetch = async (url: string) =>
			url === KNOWN_GOOD_URL
				? Response.json(knownGood("131.0.6778.85"))
				: new Response(new Uint8Array(makeZip([{ name: "other/file", data: "x" }])));
		await assert.rejects(installBrowser(state, { deps }), /has no chrome-linux64\/chrome/);
		assert.equal(readCurrent(state), null);
		assert.deepEqual(installedVersions(state), []);
	});

	it("says so when the list or the download cannot be fetched", async () => {
		const state = stateDir();
		const { deps } = offline("131.0.6778.85");
		deps.fetch = async () => new Response("nope", { status: 503 });
		await assert.rejects(installBrowser(state, { deps }), /HTTP 503/);
		deps.fetch = async () => {
			throw new Error("offline");
		};
		await assert.rejects(
			installBrowser(state, { deps }),
			/cannot reach the Chrome for Testing list: offline/,
		);
	});
});

describe("upgradeBrowser", () => {
	it("moves to the newest build and records the versions it may move forward from", async () => {
		const state = stateDir();
		await installBrowser(state, { deps: offline("131.0.6778.85").deps });
		const result = await upgradeBrowser(state, {
			deps: offline("132.0.6834.57").deps,
			profileVersions: ["130.0.6723.58", "131.0.6778.85", "133.0.0.0"],
		});
		assert.equal(result.version, "132.0.6834.57");
		assert.equal(result.previous, "131.0.6778.85");
		assert.equal(result.switched, true);
		assert.deepEqual(result.acceptedFrom, ["130.0.6723.58", "131.0.6778.85"]);
		assert.deepEqual(readCurrent(state)?.acceptedFrom, ["130.0.6723.58", "131.0.6778.85"]);
		// The old build stays on disk.
		assert.deepEqual(installedVersions(state), ["131.0.6778.85", "132.0.6834.57"]);
	});

	it("changes nothing when already on the newest build, keeping what was accepted", async () => {
		const state = stateDir();
		await installBrowser(state, { deps: offline("131.0.6778.85").deps });
		await upgradeBrowser(state, { deps: offline("132.0.6834.57").deps });
		const again = offline("132.0.6834.57");
		const result = await upgradeBrowser(state, { deps: again.deps });
		assert.equal(result.switched, false);
		assert.equal(result.downloaded, false);
		assert.deepEqual(result.acceptedFrom, ["131.0.6778.85"]);
		assert.deepEqual(again.calls, [KNOWN_GOOD_URL]);
	});

	it("does not use a managed build whose executable is missing", async () => {
		const state = stateDir();
		await installBrowser(state, { deps: offline("131.0.6778.85").deps });
		assert.ok(managedChrome(state) !== null);
		assert.equal(
			managedChrome(state, () => false),
			null,
		);
	});
});
