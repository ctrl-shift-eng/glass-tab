import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { RECORDING_LIMITS } from "../domain/browserRecording.js";
import { type RunningMcp, startMcpServer } from "./mcpServer.js";
import {
	assetPath,
	cookieOf,
	csrfProblem,
	downloadDisplayPath,
	KIT_DIR,
	loginToken,
	type StatusPort,
	sessionCookie,
	sessionValue,
	statusLink,
	statusRoutes,
	WEB_DIR,
} from "./status.js";

interface Answer {
	status: number;
	headers: Record<string, string | Array<string> | undefined>;
	body: string;
}

/** A raw request, so a test sets Host, Origin and Cookie as it likes. */
function send(
	port: number,
	options: {
		method?: string;
		path?: string;
		headers?: Record<string, string>;
		body?: unknown;
		raw?: string;
		host?: string;
	},
): Promise<Answer> {
	const body =
		options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
	return new Promise(function sent(resolve, reject) {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method: options.method ?? "GET",
				path: options.path ?? "/",
				headers: {
					host: options.host ?? `127.0.0.1:${port}`,
					...(body !== undefined ? { "content-type": "application/json" } : {}),
					...options.headers,
				},
			},
			function answered(res) {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					text += chunk;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

const secret = randomBytes(24).toString("base64url");
const calls: Array<Array<unknown>> = [];

/** A fake daemon behind the dashboard: it records each call. */
const fake: StatusPort = {
	async snapshot() {
		return { name: "glasstab", version: "9.9.9", tabs: [{ id: "t1", title: "Fixture" }] };
	},
	async focusTab(id) {
		calls.push(["focus", id]);
		return { focused: id };
	},
	async closeTab(id) {
		calls.push(["close", id]);
		if (id === "gone") throw new Error("no tab gone");
		return { closed: id };
	},
	async saveTabLog(id) {
		calls.push(["save-log", id]);
		return { tabId: id, saved: true };
	},
	async recording(id, operation, name) {
		calls.push(["recording", id, operation, name]);
		return operation === "start" ? { active: true } : { saved: { id: "r1" } };
	},
	async readRecording(id) {
		calls.push(["read-recording", id]);
		return { outline: "1. click" };
	},
	async deleteRecording(id) {
		calls.push(["delete-recording", id]);
		return { deleted: true };
	},
	async createProfile(id, label) {
		calls.push(["create-profile", id, label]);
		return { created: id };
	},
	async startProfile(id) {
		calls.push(["start-profile", id]);
		return { started: id };
	},
	async stopProfile(id) {
		calls.push(["stop-profile", id]);
		return { stopped: id };
	},
	async cancelRun(id) {
		calls.push(["cancel-run", id]);
		return { id, status: "cancelled" };
	},
	async readLog(id, kind, limit) {
		calls.push(["read-log", id, kind, limit]);
		return { tabId: id, kind, entries: [{ level: "log", text: "hello" }] };
	},
};

let mcp: RunningMcp;
let port = 0;

function origin(): string {
	return `http://127.0.0.1:${port}`;
}

function cookie(value: string = sessionValue(secret)): Record<string, string> {
	return { cookie: `other=1; ${sessionCookie(port)}=${value}` };
}

function bearer(): Record<string, string> {
	return { authorization: `Bearer ${secret}` };
}

/** A same-origin browser POST with the session cookie. */
function browserPost(path: string, body: unknown = {}): Promise<Answer> {
	return send(port, {
		method: "POST",
		path,
		body,
		headers: { ...cookie(), origin: origin(), "sec-fetch-site": "same-origin" },
	});
}

before(async () => {
	mcp = await startMcpServer({
		token: secret,
		port: 0,
		version: "9.9.9",
		serverId: "srv-test",
		tools: () => [],
		routes: statusRoutes({ token: secret, port: fake, log: () => {} }),
		log: () => {},
	});
	port = mcp.port;
});

after(async () => {
	await mcp.close();
});

beforeEach(() => {
	calls.length = 0;
});

describe("status helpers", () => {
	it("derives the login and session secrets from the token, never the token itself", () => {
		assert.notEqual(loginToken(secret), secret);
		assert.notEqual(sessionValue(secret), secret);
		assert.notEqual(loginToken(secret), sessionValue(secret));
		assert.equal(loginToken(secret), loginToken(secret));
		assert.notEqual(loginToken(secret), loginToken(`${secret}x`));
		assert.equal(
			statusLink(4317, secret),
			`http://127.0.0.1:4317/status?token=${loginToken(secret)}`,
		);
		assert.equal(sessionCookie(4317), "glasstab_session_4317");
	});

	it("reads one cookie from a Cookie header", () => {
		assert.equal(cookieOf("a=1; glasstab_session_1=xyz; b=2", "glasstab_session_1"), "xyz");
		assert.equal(cookieOf("a=1", "glasstab_session_1"), null);
		assert.equal(cookieOf(undefined, "a"), null);
	});

	it("refuses state-changing browser requests without this page's origin", () => {
		const json = { "content-type": "application/json" };
		assert.equal(csrfProblem({ ...json, origin: "http://127.0.0.1:9" }, 9, false), null);
		assert.equal(csrfProblem({ ...json, origin: "http://localhost:9" }, 9, false), null);
		assert.equal(csrfProblem({ ...json, "sec-fetch-site": "same-origin" }, 9, false), null);
		assert.match(
			csrfProblem({ ...json, origin: "http://evil.test" }, 9, false) ?? "",
			/another origin/,
		);
		assert.match(
			csrfProblem({ ...json, "sec-fetch-site": "cross-site" }, 9, false) ?? "",
			/Origin/,
		);
		assert.match(csrfProblem({ ...json }, 9, false) ?? "", /Origin/);
		assert.equal(csrfProblem({ ...json }, 9, true), null);
		assert.match(
			csrfProblem({ "content-type": "text/plain", origin: "http://127.0.0.1:9" }, 9, false) ?? "",
			/JSON/,
		);
		assert.match(csrfProblem({}, 9, true) ?? "", /JSON/);
	});

	it("resolves static paths inside their folder only", () => {
		const root = mkdtempSync(join(tmpdir(), "glasstab-status-"));
		const outside = mkdtempSync(join(tmpdir(), "glasstab-outside-"));
		try {
			mkdirSync(join(root, "css"));
			writeFileSync(join(root, "css", "a.css"), "x{}");
			writeFileSync(join(root, "secret.txt"), "no");
			writeFileSync(join(outside, "b.css"), "y{}");
			symlinkSync(join(outside, "b.css"), join(root, "css", "link.css"));
			const folders = new Set(["css"]);
			assert.deepEqual(assetPath(root, "css/a.css", folders), { file: join(root, "css", "a.css") });
			assert.deepEqual(assetPath(root, "css/%2e%2e/secret.txt", folders), { problem: "bad" });
			assert.deepEqual(assetPath(root, "css/..%2Fsecret.txt", folders), { problem: "bad" });
			assert.deepEqual(assetPath(root, "css/a%5C..%5Cb.css", folders), { problem: "bad" });
			assert.deepEqual(assetPath(root, "css//a.css", folders), { problem: "bad" });
			assert.deepEqual(assetPath(root, "css/a%00.css", folders), { problem: "bad" });
			assert.deepEqual(assetPath(root, "css/%E0%A4%A", folders), { problem: "bad" });
			assert.deepEqual(assetPath(root, "secret.txt", folders), { problem: "missing" });
			assert.deepEqual(assetPath(root, "css/link.css", folders), { problem: "missing" });
			assert.deepEqual(assetPath(root, "css/none.css", folders), { problem: "missing" });
			assert.deepEqual(assetPath(root, "css/a.exe", folders), { problem: "missing" });
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("shows a download's path relative to the home, or only its name outside it", () => {
		const home = join(tmpdir(), "glasstab-home");
		assert.equal(
			downloadDisplayPath(home, join(home, "downloads", "report.txt")),
			"downloads/report.txt",
		);
		assert.equal(downloadDisplayPath(home, join(home, "..foo.txt")), "..foo.txt");
		assert.equal(
			downloadDisplayPath(home, join(tmpdir(), "elsewhere", "report.csv")),
			"report.csv",
		);
		assert.equal(downloadDisplayPath(home, join(home, "..", "sibling", "a.zip")), "a.zip");
		assert.equal(downloadDisplayPath(home, ""), "");
	});
});

describe("status sign-in", () => {
	it("trades the link's token for an HttpOnly SameSite=Strict cookie and a 303 without the token", async () => {
		const answer = await send(port, { path: `/status?token=${loginToken(secret)}` });
		assert.equal(answer.status, 303);
		assert.equal(answer.headers.location, "/status");
		const set = String(answer.headers["set-cookie"]);
		assert.match(set, new RegExp(`^${sessionCookie(port)}=${sessionValue(secret)};`));
		assert.match(set, /HttpOnly/);
		assert.match(set, /SameSite=Strict/);
		assert.match(set, /Path=\//);
		assert.doesNotMatch(set, new RegExp(secret));
		assert.equal(answer.headers["referrer-policy"], "no-referrer");
	});

	it("serves the dashboard with the cookie or the bearer token", async () => {
		for (const headers of [cookie(), bearer()]) {
			const page = await send(port, { path: "/status", headers });
			assert.equal(page.status, 200);
			assert.match(String(page.headers["content-type"]), /text\/html/);
			assert.match(page.body, /<title>GlassTab status<\/title>/);
			assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);
			assert.equal(page.headers["x-frame-options"], "DENY");
		}
	});

	it("answers 401 with the sign-in help when not signed in", async () => {
		const page = await send(port, { path: "/status" });
		assert.equal(page.status, 401);
		assert.match(page.body, /glasstab status --open/);
		assert.equal(page.headers["set-cookie"], undefined);
	});

	it("answers 401 and sets no cookie for a wrong token, a wrong cookie or the raw bearer token", async () => {
		for (const path of [
			"/status?token=wrong",
			"/status?token=",
			`/status?token=${encodeURIComponent(secret)}`,
		]) {
			const page = await send(port, { path });
			assert.equal(page.status, 401, path);
			assert.equal(page.headers["set-cookie"], undefined);
		}
		const wrong = await send(port, { path: "/status", headers: cookie("forged") });
		assert.equal(wrong.status, 401);
		const otherPort = await send(port, {
			path: "/status",
			headers: { cookie: `glasstab_session_1=${sessionValue(secret)}` },
		});
		assert.equal(otherPort.status, 401);
		const api = await send(port, { path: "/api/status" });
		assert.equal(api.status, 401);
		assert.match(api.body, /not signed in/);
	});
});

describe("status Host and Origin checks", () => {
	it("refuses another Host on the page, the API and an action (403)", async () => {
		for (const options of [
			{ path: "/status", headers: cookie() },
			{ path: "/api/status", headers: cookie() },
			{ path: "/assets/status/status.css" },
		]) {
			const answer = await send(port, { ...options, host: `evil.test:${port}` });
			assert.equal(answer.status, 403, options.path);
		}
		const post = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/focus",
			body: {},
			host: `evil.test:${port}`,
			headers: { ...cookie(), origin: origin() },
		});
		assert.equal(post.status, 403);
		assert.equal(calls.length, 0);
	});

	it("refuses a page on another origin, on GET and POST (403)", async () => {
		const get = await send(port, {
			path: "/api/status",
			headers: { ...cookie(), origin: "http://evil.test" },
		});
		assert.equal(get.status, 403);
		const post = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/close",
			body: {},
			headers: { ...cookie(), origin: "http://evil.test" },
		});
		assert.equal(post.status, 403);
		const sameHostOtherPort = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/close",
			body: {},
			headers: { ...cookie(), origin: "http://127.0.0.1:1" },
		});
		assert.equal(sameHostOtherPort.status, 403);
		assert.equal(calls.length, 0);
	});

	it("refuses a cookie-only POST with no Origin, a cross-site fetch, or a non-JSON body (403)", async () => {
		const bare = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/close",
			body: {},
			headers: cookie(),
		});
		assert.equal(bare.status, 403);
		assert.match(bare.body, /Origin/);
		const crossSite = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/close",
			body: {},
			headers: { ...cookie(), "sec-fetch-site": "cross-site" },
		});
		assert.equal(crossSite.status, 403);
		const form = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/close",
			headers: {
				...cookie(),
				origin: origin(),
				"content-type": "application/x-www-form-urlencoded",
			},
		});
		assert.equal(form.status, 403);
		assert.match(form.body, /JSON/);
		assert.equal(calls.length, 0);
	});

	it("needs a session for an action even from this origin (401)", async () => {
		const answer = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/focus",
			body: {},
			headers: { origin: origin() },
		});
		assert.equal(answer.status, 401);
		assert.equal(calls.length, 0);
	});
});

describe("status API", () => {
	it("answers the snapshot to a session or the bearer token", async () => {
		for (const headers of [cookie(), bearer()]) {
			const answer = await send(port, { path: "/api/status", headers });
			assert.equal(answer.status, 200);
			assert.equal(JSON.parse(answer.body).version, "9.9.9");
		}
	});

	it("runs tab actions: focus, close, save log, start and stop a recording", async () => {
		assert.equal((await browserPost("/api/status/tabs/t1/focus")).status, 200);
		assert.equal((await browserPost("/api/status/tabs/t1/close")).status, 200);
		assert.equal((await browserPost("/api/status/tabs/t1/save-log")).status, 200);
		const start = await browserPost("/api/status/tabs/t1/recording", {
			operation: "start",
			name: "Checkout",
		});
		assert.equal(start.status, 200);
		assert.deepEqual(JSON.parse(start.body), { ok: true, result: { active: true } });
		assert.equal(
			(await browserPost("/api/status/tabs/t1/recording", { operation: "stop" })).status,
			200,
		);
		assert.deepEqual(calls, [
			["focus", "t1"],
			["close", "t1"],
			["save-log", "t1"],
			["recording", "t1", "start", "Checkout"],
			["recording", "t1", "stop", undefined],
		]);
	});

	it("takes a recording name up to the recording limit (80 characters), the form's maxlength too", async () => {
		const longest = "n".repeat(RECORDING_LIMITS.name);
		const ok = await browserPost("/api/status/tabs/t1/recording", {
			operation: "start",
			name: longest,
		});
		assert.equal(ok.status, 200);
		const tooLong = await browserPost("/api/status/tabs/t1/recording", {
			operation: "start",
			name: `${longest}n`,
		});
		assert.equal(tooLong.status, 400);
		assert.deepEqual(calls, [["recording", "t1", "start", longest]]);
		const html = readFileSync(join(WEB_DIR, "index.html"), "utf8");
		assert.match(html, new RegExp(`id="record-name" maxlength="${RECORDING_LIMITS.name}"`));
	});

	it("runs profile, recording and run actions", async () => {
		assert.equal(
			(await browserPost("/api/status/profiles", { id: "work", label: "Work" })).status,
			200,
		);
		assert.equal((await browserPost("/api/status/profiles/work/start")).status, 200);
		assert.equal((await browserPost("/api/status/profiles/work/stop")).status, 200);
		assert.equal((await browserPost("/api/status/recordings/r-1/delete")).status, 200);
		assert.equal((await browserPost("/api/status/runs/run_1/cancel")).status, 200);
		assert.deepEqual(calls, [
			["create-profile", "work", "Work"],
			["start-profile", "work"],
			["stop-profile", "work"],
			["delete-recording", "r-1"],
			["cancel-run", "run_1"],
		]);
	});

	it("takes an action with the bearer token and no Origin (the CLI)", async () => {
		const answer = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/focus",
			body: {},
			headers: bearer(),
		});
		assert.equal(answer.status, 200);
		assert.deepEqual(calls, [["focus", "t1"]]);
	});

	it("reads a saved log and a recording", async () => {
		const log = await send(port, {
			path: "/api/status/logs/t1?kind=network&limit=5",
			headers: cookie(),
		});
		assert.equal(log.status, 200);
		assert.equal(JSON.parse(log.body).entries[0].text, "hello");
		const recording = await send(port, { path: "/api/status/recordings/r-1", headers: cookie() });
		assert.equal(recording.status, 200);
		assert.equal(JSON.parse(recording.body).outline, "1. click");
		assert.deepEqual(calls, [
			["read-log", "t1", "network", 5],
			["read-recording", "r-1"],
		]);
	});

	it("refuses bad input (400), unknown routes and things (404)", async () => {
		assert.equal((await browserPost("/api/status/tabs/BAD!/focus")).status, 400);
		assert.equal(
			(await browserPost("/api/status/tabs/t1/recording", { operation: "x" })).status,
			400,
		);
		assert.equal((await browserPost("/api/status/profiles", { id: "Not Valid" })).status, 400);
		assert.equal((await browserPost("/api/status/tabs/t1/explode")).status, 404);
		assert.equal((await browserPost("/api/status/tabs/gone/close")).status, 404);
		const kind = await send(port, { path: "/api/status/logs/t1?kind=disk", headers: cookie() });
		assert.equal(kind.status, 400);
		const limit = await send(port, { path: "/api/status/logs/t1?limit=0", headers: cookie() });
		assert.equal(limit.status, 400);
		const notJson = await send(port, {
			method: "POST",
			path: "/api/status/tabs/t1/focus",
			raw: "{no",
			headers: { ...cookie(), origin: origin() },
		});
		assert.equal(notJson.status, 400);
		// Only the close of a tab that is gone reached the daemon.
		assert.deepEqual(calls, [["close", "gone"]]);
		const put = await send(port, {
			method: "PUT",
			path: "/api/status",
			headers: { ...cookie(), origin: origin() },
		});
		assert.equal(put.status, 405);
	});
});

describe("status static files", () => {
	it("serves the dashboard's files and the pinned kit's runtime files without a session", async () => {
		const css = await send(port, { path: "/assets/status/status.css" });
		assert.equal(css.status, 200);
		assert.match(String(css.headers["content-type"]), /text\/css/);
		const kit = await send(port, { path: "/assets/cse-kit/css/cse-kit.css" });
		assert.equal(kit.status, 200);
		const font = await send(port, {
			path: "/assets/cse-kit/fonts/IBMPlexSans-Regular-Latin.woff2",
		});
		assert.equal(font.status, 200);
		assert.equal(font.headers["content-type"], "font/woff2");
		const mark = await send(port, { path: "/assets/cse-kit/svg/cse-micro-light.svg" });
		assert.equal(mark.status, 200);
		assert.equal(mark.headers["x-content-type-options"], "nosniff");
	});

	it("refuses path traversal and files outside the runtime folders", async () => {
		for (const path of [
			"/assets/cse-kit/css/..%2F..%2F..%2Fpackage.json",
			"/assets/cse-kit/css/%2e%2e%2fcse-kit.lock.json",
			"/assets/status/..%5C..%5Cpackage.json",
			"/assets/status/%00.css",
			"/assets/status/",
			"/assets/cse-kit//css/cse-kit.css",
		]) {
			const answer = await send(port, { path });
			assert.equal(answer.status, 400, path);
		}
		for (const path of [
			"/assets/cse-kit/bin/cse-kit.mjs",
			"/assets/cse-kit/cse-kit.lock.json",
			"/assets/cse-kit/css/none.css",
			"/assets/status/index.html.bak",
			"/assets/cse-kit/../../package.json",
			"/assets/status/../../src/main/status.ts",
		]) {
			const answer = await send(port, { path });
			assert.ok([403, 404].includes(answer.status), `${path}: ${answer.status}`);
		}
	});

	it("finds the shipped web and kit folders", () => {
		assert.ok("file" in assetPath(WEB_DIR, "status.js"));
		assert.ok("file" in assetPath(KIT_DIR, "js/cse-theme.js"));
	});
});
