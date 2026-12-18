import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	ADVANCED_LIMITS,
	boundedValue,
	COOKIE_REFUSAL,
	cdpProblem,
	controlPolicy,
	DEFAULT_POLICY,
	evaluateProblem,
	isBase64,
	isCookieCommand,
	isFileName,
	LOCAL_UPLOAD_REFUSAL,
	rangeProblem,
	recordingProblem,
	stageProblem,
	storageProblem,
	storageScript,
	uploadProblem,
} from "./browserAdvanced.js";

const ALLOW = { allowCookies: true };
const BLOCK = { allowCookies: false };
const b64 = Buffer.from("hello").toString("base64");

describe("the policy", () => {
	it("refuses cookies and host paths by default", () => {
		assert.deepEqual(controlPolicy([], {}), DEFAULT_POLICY);
	});

	it("reads the flags", () => {
		assert.deepEqual(
			controlPolicy([
				"--allow-cookies",
				"--allow-local-uploads",
				"--upload-dir",
				"/srv/a",
				"--upload-dir=/srv/b",
			]),
			{ allowCookies: true, allowLocalUploads: true, uploadDirs: ["/srv/a", "/srv/b"] },
		);
	});

	it("reads the environment", () => {
		assert.deepEqual(
			controlPolicy([], {
				GLASSTAB_ALLOW_COOKIES: "1",
				GLASSTAB_ALLOW_LOCAL_UPLOADS: "true",
				GLASSTAB_UPLOAD_DIRS: "/srv/a::/srv/b ",
			}),
			{ allowCookies: true, allowLocalUploads: true, uploadDirs: ["/srv/a", "/srv/b"] },
		);
		assert.equal(controlPolicy([], { GLASSTAB_ALLOW_COOKIES: "0" }).allowCookies, false);
		assert.equal(controlPolicy([], { GLASSTAB_ALLOW_COOKIES: "no" }).allowCookies, false);
	});

	it("ignores a dangling --upload-dir", () => {
		assert.deepEqual(controlPolicy(["--upload-dir"]).uploadDirs, []);
	});
});

describe("raw CDP", () => {
	it("blocks every cookie command by default, naming the opt-in", () => {
		for (const method of [
			"Network.getCookies",
			"Network.getAllCookies",
			"Network.setCookie",
			"Network.setCookies",
			"Network.deleteCookies",
			"Network.clearBrowserCookies",
			"Storage.getCookies",
			"Storage.setCookies",
			"Storage.clearCookies",
		]) {
			assert.ok(isCookieCommand(method), method);
			const problem = cdpProblem(method, {}, BLOCK);
			assert.equal(problem, COOKIE_REFUSAL, method);
			assert.match(String(problem), /--allow-cookies/);
			assert.match(String(problem), /GLASSTAB_ALLOW_COOKIES=1/);
		}
	});

	it("allows cookie commands with --allow-cookies, the Storage ones too", () => {
		assert.equal(cdpProblem("Network.getCookies", {}, ALLOW), null);
		assert.equal(cdpProblem("Storage.getCookies", {}, ALLOW), null);
		assert.equal(cdpProblem("Network.clearBrowserCookies", undefined, ALLOW), null);
		// Params must be an object for every command, cookie commands allowed or not.
		for (const params of ["x", 1, null, ["a"], true]) {
			assert.equal(cdpProblem("Network.getCookies", params, ALLOW), "params must be an object");
			assert.equal(cdpProblem("Storage.getCookies", params, BLOCK), "params must be an object");
			assert.equal(cdpProblem("Page.reload", params, ALLOW), "params must be an object");
		}
	});

	it("allows the tab's own domains", () => {
		for (const method of [
			"Runtime.evaluate",
			"DOM.getDocument",
			"Network.getResponseBody",
			"Page.reload",
			"Input.dispatchKeyEvent",
			"IndexedDB.requestDatabaseNames",
			"CacheStorage.requestCacheNames",
		])
			assert.equal(cdpProblem(method, {}, BLOCK), null, method);
	});

	it("refuses what reaches past the tab", () => {
		for (const method of [
			"Browser.close",
			"Target.createTarget",
			"Storage.clearDataForOrigin",
			"SystemInfo.getInfo",
			"Page.navigate",
			"Page.close",
			"Page.crash",
			"Page.captureSnapshot",
			"DOM.setFileInputFiles",
			"DOM.getFileInfo",
			"Page.setDownloadBehavior",
			"Network.loadNetworkResource",
		])
			assert.notEqual(cdpProblem(method, {}, ALLOW), null, method);
	});

	it("refuses a drag that carries files", () => {
		assert.notEqual(
			cdpProblem("Input.dispatchDragEvent", { data: { files: ["/etc/hosts"] } }, ALLOW),
			null,
		);
		assert.notEqual(cdpProblem("Input.dispatchDragEvent", { data: "x" }, ALLOW), null);
		assert.equal(
			cdpProblem("Input.dispatchDragEvent", { type: "dragEnter", x: 1, y: 1 }, ALLOW),
			null,
		);
	});

	it("checks the shape", () => {
		assert.notEqual(cdpProblem(42, {}, ALLOW), null);
		assert.notEqual(cdpProblem("Runtime.evaluate", [], ALLOW), null);
	});
});

describe("storage arguments", () => {
	it("reads every store", () => {
		for (const store of ["local", "session", "indexeddb", "caches"])
			assert.equal(storageProblem({ store }, false, BLOCK), null, store);
		assert.equal(
			storageProblem(
				{ store: "indexeddb", name: "db", key: "items", recordKey: [1, "a"] },
				false,
				BLOCK,
			),
			null,
		);
	});

	it("refuses the cookies store unless allowed", () => {
		assert.equal(storageProblem({ store: "cookies" }, false, BLOCK), COOKIE_REFUSAL);
		assert.equal(
			storageProblem({ store: "cookies", operation: "clear" }, true, BLOCK),
			COOKIE_REFUSAL,
		);
		assert.equal(storageProblem({ store: "cookies" }, false, ALLOW), null);
	});

	it("checks writes", () => {
		assert.equal(
			storageProblem({ store: "local", operation: "set", key: "k", value: "v" }, true, BLOCK),
			null,
		);
		assert.match(
			String(storageProblem({ store: "local", operation: "set", key: "k" }, true, BLOCK)),
			/value/,
		);
		assert.match(
			String(storageProblem({ store: "session", operation: "delete" }, true, BLOCK)),
			/key/,
		);
		assert.equal(storageProblem({ store: "session", operation: "clear" }, true, BLOCK), null);
		assert.match(
			String(storageProblem({ store: "local", operation: "drop", key: "k" }, true, BLOCK)),
			/operation/,
		);
		assert.match(
			String(storageProblem({ store: "caches", operation: "set", name: "c" }, true, BLOCK)),
			/evaluate_browser/,
		);
		assert.match(
			String(
				storageProblem(
					{ store: "indexeddb", operation: "set", name: "db", key: "s", value: "{not json" },
					true,
					BLOCK,
				),
			),
			/JSON/,
		);
		assert.match(
			String(storageProblem({ store: "indexeddb", operation: "set", value: "1" }, true, BLOCK)),
			/name/,
		);
		assert.match(
			String(storageProblem({ store: "caches", operation: "delete" }, true, BLOCK)),
			/name/,
		);
	});

	it("checks cookie writes when allowed", () => {
		assert.equal(
			storageProblem(
				{ store: "cookies", operation: "set", cookie: { name: "a", value: "b", path: "/" } },
				true,
				ALLOW,
			),
			null,
		);
		assert.match(
			String(
				storageProblem(
					{
						store: "cookies",
						operation: "set",
						cookie: { name: "a", value: "b", domain: "x.test" },
					},
					true,
					ALLOW,
				),
			),
			/page's own/,
		);
		assert.match(
			String(storageProblem({ store: "cookies", operation: "delete" }, true, ALLOW)),
			/key/,
		);
	});

	it("bounds ranges and keys", () => {
		assert.notEqual(storageProblem({ store: "local", limit: 0 }, false, BLOCK), null);
		assert.notEqual(storageProblem({ store: "local", limit: 201 }, false, BLOCK), null);
		assert.notEqual(storageProblem({ store: "local", key: "k".repeat(1001) }, false, BLOCK), null);
		assert.notEqual(
			storageProblem({ store: "indexeddb", recordKey: { a: 1 } }, false, BLOCK),
			null,
		);
		assert.notEqual(storageProblem({ store: "disk" }, false, BLOCK), null);
	});

	it("makes a script that parses", () => {
		for (const [args, write] of [
			[{ store: "local" }, false],
			[{ store: "session", operation: "set", key: "a", value: "b" }, true],
			[{ store: "caches", name: "c", key: "/x" }, false],
			[{ store: "indexeddb", name: "db", key: "s", recordKey: "k" }, false],
			[{ store: "indexeddb", operation: "clear" }, true],
		] as const) {
			const script = storageScript(args, write);
			assert.doesNotThrow(() => new Function(`return ${script}`), JSON.stringify(args));
			assert.ok(script.includes(JSON.stringify(args)));
		}
	});

	it("carries a key that looks like code as data", () => {
		const script = storageScript({ store: "local", key: "'); alert(1); ('" }, false);
		assert.ok(script.includes(JSON.stringify("'); alert(1); ('")));
		assert.doesNotThrow(() => new Function(`return ${script}`));
	});
});

describe("staging and uploads", () => {
	it("checks a file's name and base64", () => {
		assert.ok(isFileName("notes.txt"));
		for (const bad of [
			"",
			".",
			"..",
			"a/b",
			"a\\b",
			`a${String.fromCharCode(0)}b`,
			"x".repeat(256),
		])
			assert.equal(isFileName(bad), false, JSON.stringify(bad));
		assert.ok(isBase64(b64));
		assert.equal(isBase64("abc"), false);
		assert.equal(isBase64("ab$="), false);
		assert.equal(isBase64("A".repeat(8), 3), false);
	});

	it("checks a staged piece and where it continues", () => {
		assert.equal(stageProblem({ name: "a.bin", data: b64 }), null);
		assert.equal(stageProblem({ name: "a.bin", data: b64, offset: 0 }), null);
		assert.equal(stageProblem({ name: "a.bin", data: b64, fileId: "s1", offset: 5 }), null);
		assert.notEqual(stageProblem({ name: "a.bin", data: b64, offset: 5 }), null);
		assert.notEqual(stageProblem({ name: "a.bin", data: b64, fileId: "s1" }), null);
		assert.notEqual(stageProblem({ name: "../a", data: b64 }), null);
		assert.notEqual(stageProblem({ name: "a", data: "not base64!" }), null);
	});

	it("takes base64 files and staged ids by default", () => {
		assert.equal(
			uploadProblem(
				{ selector: "#up", files: [{ name: "a.txt", data: b64 }], fileIds: ["s1"] },
				DEFAULT_POLICY,
			),
			null,
		);
		assert.equal(uploadProblem({ ref: "t1.1.2", fileIds: ["s1"] }, DEFAULT_POLICY), null);
	});

	it("refuses host paths by default, naming both opt-ins", () => {
		const problem = uploadProblem({ selector: "#up", paths: ["/tmp/a.txt"] }, DEFAULT_POLICY);
		assert.equal(problem, LOCAL_UPLOAD_REFUSAL);
		assert.match(String(problem), /--allow-local-uploads/);
		assert.match(String(problem), /--upload-dir/);
	});

	it("takes absolute host paths when a policy allows them", () => {
		const local = { allowLocalUploads: true, uploadDirs: [] };
		const scoped = { allowLocalUploads: false, uploadDirs: ["/srv/up"] };
		assert.equal(uploadProblem({ selector: "#up", paths: ["/srv/up/a.txt"] }, local), null);
		assert.equal(uploadProblem({ selector: "#up", paths: ["/srv/up/a.txt"] }, scoped), null);
		assert.match(String(uploadProblem({ selector: "#up", paths: ["a.txt"] }, scoped)), /absolute/);
	});

	it("checks the target and the counts", () => {
		assert.match(String(uploadProblem({ fileIds: ["s1"] }, DEFAULT_POLICY)), /ref or selector/);
		assert.match(
			String(uploadProblem({ ref: "a", selector: "#b", fileIds: ["s1"] }, DEFAULT_POLICY)),
			/ref or selector/,
		);
		assert.match(
			String(uploadProblem({ ref: "a", nth: 1, fileIds: ["s"] }, DEFAULT_POLICY)),
			/nth/,
		);
		assert.match(String(uploadProblem({ selector: "#up" }, DEFAULT_POLICY)), /needs/);
		assert.match(
			String(
				uploadProblem(
					{ selector: "#up", fileIds: Array.from({ length: 9 }, (_, i) => `s${i}`) },
					DEFAULT_POLICY,
				),
			),
			/at most/,
		);
		assert.notEqual(
			uploadProblem({ selector: "#up", files: [{ name: "../x", data: b64 }] }, DEFAULT_POLICY),
			null,
		);
	});
});

describe("other commands", () => {
	it("bounds what crosses the wire", () => {
		assert.deepEqual(boundedValue({ a: 1 }), { value: { a: 1 }, truncated: false });
		assert.deepEqual(boundedValue(undefined), { value: null, truncated: false });
		const big = boundedValue("x".repeat(100), 40);
		assert.equal(big.truncated, true);
		assert.equal(big.totalBytes, 102);
		assert.equal(String(big.json).length, 20);
	});

	it("checks evaluate, ranges and recordings", () => {
		assert.equal(evaluateProblem({ expression: "1 + 1" }), null);
		assert.notEqual(evaluateProblem({ expression: "  " }), null);
		assert.notEqual(evaluateProblem({ expression: "x".repeat(ADVANCED_LIMITS.script + 1) }), null);
		assert.equal(rangeProblem({ offset: 0, maxBytes: 10 }), null);
		assert.notEqual(rangeProblem({ maxBytes: 0 }), null);
		assert.equal(recordingProblem({ command: "record-status" }), null);
		assert.equal(recordingProblem({ command: "recordings", limit: 5 }), null);
		assert.notEqual(recordingProblem({ command: "replay" }), null);
	});
});
