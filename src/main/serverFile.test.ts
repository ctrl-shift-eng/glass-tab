import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import {
	acquireStartupLock,
	bearerOf,
	DAEMON_FLAG,
	ensureToken,
	isServerCommand,
	liveServer,
	lockFile,
	parseServer,
	readServer,
	readToken,
	removeServer,
	runningServer,
	type StopDeps,
	serverFile,
	stopServer,
	TokenError,
	tokenMatches,
	waitForServer,
	waitForStartupLock,
	writeServer,
} from "./serverFile.js";
import { tokenFile } from "./state.js";

const root = tempDir("server-file");
after(root.done);
let n = 0;

function state(): string {
	return join(root.dir, `state-${++n}`);
}

describe("the token", () => {
	it("is made once, 0600, and read back the same", () => {
		const s = state();
		assert.equal(readToken(s), null);
		const made = ensureToken(s);
		assert.match(made, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(statSync(tokenFile(s)).mode & 0o777, 0o600);
		assert.equal(statSync(s).mode & 0o777, 0o700);
		assert.equal(ensureToken(s), made);
		assert.equal(readToken(s), made);
	});

	it("tightens a token file others could read", () => {
		const s = state();
		const made = ensureToken(s);
		chmodSync(tokenFile(s), 0o644);
		assert.equal(readToken(s), made);
		assert.equal(statSync(tokenFile(s)).mode & 0o777, 0o600);
	});

	it("refuses a file that holds no token", () => {
		const s = state();
		ensureToken(s);
		writeFileSync(tokenFile(s), "short\n");
		assert.throws(() => readToken(s), TokenError);
	});

	it("compares tokens in constant time and reads bearer headers", () => {
		assert.ok(tokenMatches("abc", "abc"));
		assert.ok(!tokenMatches("abc", "abd"));
		assert.ok(!tokenMatches("abc", "abcd"));
		assert.ok(!tokenMatches("abc", null));
		assert.equal(bearerOf(`Bearer ${"x".repeat(10)}`), "x".repeat(10));
		assert.equal(bearerOf("Basic abc"), null);
		assert.equal(bearerOf(undefined), null);
	});
});

describe("server.json", () => {
	it("reads only a well-formed record", () => {
		assert.deepEqual(parseServer('{"pid": 10, "port": 4000, "version": "0.1.0"}'), {
			pid: 10,
			port: 4000,
			version: "0.1.0",
		});
		assert.equal(parseServer('{"pid": 0, "port": 4000}'), null);
		assert.equal(parseServer('{"pid": 10, "port": 70000}'), null);
		assert.equal(parseServer("nope"), null);
	});

	it("writes atomically, owner only, and is removed only by its own pid", () => {
		const s = state();
		writeServer(s, { pid: 4242, port: 4100 });
		assert.equal(statSync(serverFile(s)).mode & 0o777, 0o600);
		assert.deepEqual(readServer(s), { pid: 4242, port: 4100 });
		assert.equal(removeServer(s, 1), false);
		assert.ok(existsSync(serverFile(s)));
		assert.equal(removeServer(s, 4242), true);
		assert.equal(readServer(s), null);
	});

	it("trusts a pid only when its command line is a GlassTab daemon's", async () => {
		const s = state();
		writeServer(s, { pid: 4242, port: 4100 });
		assert.ok(isServerCommand(`node /opt/glasstab/dist/cli.js ${DAEMON_FLAG}`));
		assert.ok(!isServerCommand("node other.js"));
		assert.deepEqual(
			runningServer(s, () => `node cli.js ${DAEMON_FLAG}`),
			{ pid: 4242, port: 4100 },
		);
		assert.equal(
			runningServer(s, () => "/usr/bin/vim"),
			null,
		);
		assert.equal(
			runningServer(s, () => null),
			null,
		);
		const byPort = await liveServer(
			s,
			() => "/usr/bin/vim",
			async () => true,
		);
		assert.deepEqual(byPort, { pid: 4242, port: 4100, byPort: true });
		assert.equal(
			await liveServer(
				s,
				() => null,
				async () => true,
			),
			null,
		);
		assert.equal(
			await liveServer(
				s,
				() => "/usr/bin/vim",
				async () => false,
			),
			null,
		);
		const found = await waitForServer(s, { timeoutMs: 50, pollMs: 5, command: () => DAEMON_FLAG });
		assert.equal(found?.port, 4100);
		assert.equal(await waitForServer(s, { timeoutMs: 20, pollMs: 5, command: () => null }), null);
	});
});

describe("stopServer", () => {
	function deps(overrides: Partial<StopDeps> = {}) {
		const lines: Array<string> = [];
		const killed: Array<number> = [];
		const d: StopDeps = {
			post: async () => ({ ok: true, pid: 77 }),
			kill: (pid) => killed.push(pid),
			alive: () => false,
			answers: async () => false,
			until: async (done) => Boolean(await done()),
			log: (line) => lines.push(line),
			...overrides,
		};
		return { d, lines, killed };
	}

	it("asks the daemon to stop and waits for the pid it names", async () => {
		const t = deps();
		assert.equal(await stopServer({ pid: 10, port: 4000 }, t.d), true);
		assert.deepEqual(t.killed, []);
		assert.match(t.lines.at(-1) ?? "", /pid 77/);
	});

	it("signals a trusted pid that did not take the stop", async () => {
		const t = deps({ post: async () => null });
		assert.equal(await stopServer({ pid: 10, port: 4000 }, t.d), true);
		assert.deepEqual(t.killed, [10]);
	});

	it("never signals a pid found only by its port", async () => {
		const t = deps({ post: async () => ({ ok: false }) });
		assert.equal(await stopServer({ pid: 10, port: 4000, byPort: true }, t.d), false);
		assert.deepEqual(t.killed, []);
		assert.match(t.lines[0] ?? "", /not signalling/);
	});

	it("says when the daemon is still running", async () => {
		const t = deps({ alive: () => true });
		assert.equal(await stopServer({ pid: 10, port: 4000 }, t.d), false);
		assert.match(t.lines.at(-1) ?? "", /still running/);
	});
});

describe("the startup lock", () => {
	it("is held by one taker until released", () => {
		const s = state();
		const lock = acquireStartupLock(s, { pid: 1001, alive: () => true });
		assert.ok(lock);
		assert.equal(statSync(lockFile(s)).mode & 0o777, 0o600);
		assert.equal(acquireStartupLock(s, { pid: 1002, alive: () => true }), null);
		lock.release();
		assert.ok(!existsSync(lockFile(s)));
		const next = acquireStartupLock(s, { pid: 1002, alive: () => true });
		assert.ok(next);
		next.release();
	});

	it("recovers a lock whose holder died", () => {
		const s = state();
		const dead = acquireStartupLock(s, { pid: 2001, alive: () => true });
		assert.ok(dead);
		const taken = acquireStartupLock(s, { pid: 2002, alive: (pid) => pid !== 2001 });
		assert.ok(taken);
		assert.match(readFileSync(lockFile(s), "utf8"), /"pid":2002/);
		// The dead holder's release never removes the new holder's lock.
		dead.release();
		assert.ok(existsSync(lockFile(s)));
		taken.release();
	});

	it("recovers a lock older than the stale limit, and a broken one after a moment", () => {
		const s = state();
		let now = 1_000_000;
		acquireStartupLock(s, { pid: 3001, alive: () => true, now: () => now });
		now += 1000;
		assert.equal(
			acquireStartupLock(s, { pid: 3002, alive: () => true, now: () => now, staleMs: 5000 }),
			null,
		);
		now += 10_000;
		assert.ok(
			acquireStartupLock(s, { pid: 3002, alive: () => true, now: () => now, staleMs: 5000 }),
		);

		const broken = state();
		acquireStartupLock(broken, { pid: 1 })?.release();
		writeFileSync(lockFile(broken), "garbage");
		assert.equal(acquireStartupLock(broken, { pid: 3003 }), null);
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockFile(broken), old, old);
		assert.ok(acquireStartupLock(broken, { pid: 3003 }));
	});

	it("waits for a lock held now", async () => {
		const s = state();
		const held = acquireStartupLock(s, { pid: 4001, alive: () => true });
		setTimeout(() => held?.release(), 30);
		const waited = await waitForStartupLock(s, {
			pid: 4002,
			alive: () => true,
			pollMs: 5,
			timeoutMs: 2000,
		});
		assert.ok(waited);
		waited.release();
		const s2 = state();
		acquireStartupLock(s2, { pid: 4003, alive: () => true });
		assert.equal(
			await waitForStartupLock(s2, { pid: 4004, alive: () => true, pollMs: 5, timeoutMs: 30 }),
			null,
		);
	});

	it("lets exactly one of many processes starting at once take it, even over a stale lock", async () => {
		for (const stale of [false, true]) {
			const s = state();
			mkdirSync(s, { recursive: true });
			if (stale)
				writeFileSync(lockFile(s), `${JSON.stringify({ pid: 999_999_999, at: Date.now() })}\n`);
			const moduleUrl = new URL("./serverFile.js", import.meta.url).href;
			const startAt = Date.now() + 400;
			const script = [
				`import { acquireStartupLock } from ${JSON.stringify(moduleUrl)};`,
				`while (Date.now() < ${startAt}) {}`,
				`const lock = acquireStartupLock(${JSON.stringify(s)});`,
				"process.stdout.write(lock ? 'won' : 'lost');",
				"setTimeout(() => {}, 300);",
			].join("\n");
			const results = await Promise.all(
				Array.from(
					{ length: 8 },
					() =>
						new Promise<string>((resolve, reject) => {
							const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
								stdio: ["ignore", "pipe", "pipe"],
							});
							let out = "";
							let err = "";
							child.stdout.on("data", (chunk: Buffer) => {
								out += chunk.toString();
							});
							child.stderr.on("data", (chunk: Buffer) => {
								err += chunk.toString();
							});
							child.on("error", reject);
							child.on("exit", () => (err ? reject(new Error(err)) : resolve(out)));
						}),
				),
			);
			assert.equal(
				results.filter((r) => r === "won").length,
				1,
				`stale=${stale}: ${results.join(",")}`,
			);
			assert.equal(results.filter((r) => r === "lost").length, 7);
		}
	});
});
