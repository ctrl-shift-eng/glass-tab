import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Cdp } from "./cdp.js";
import type { RunningChrome } from "./chrome.js";
import { tempDir } from "./fakes.test.js";
import { createProfile, profileDir } from "./profiles.js";
import { stopAll } from "./stop.js";

const root = tempDir("stop");
after(root.done);
let n = 0;

function state(): string {
	return join(root.dir, `state-${++n}`);
}

function fakeChrome(): RunningChrome {
	return { cdp: {} as Cdp, port: 9222, launched: false };
}

describe("stopAll", () => {
	it("says so when nothing runs", async () => {
		const lines: Array<string> = [];
		const result = await stopAll(state(), {
			log: (l) => lines.push(l),
			find: async () => null,
			pids: () => [],
		});
		assert.deepEqual(result, { code: 0, daemonStopped: false, chromesQuit: [] });
		assert.deepEqual(lines, ["no daemon running", "Chrome is not running"]);
	});

	it("stops the daemon, then quits each Chrome still running on a profile", async () => {
		const s = state();
		createProfile(s, { id: "work" });
		const running = new Set([profileDir(s, "default"), profileDir(s, "work")]);
		const closed: Array<string> = [];
		const result = await stopAll(s, {
			log: () => {},
			find: async () => ({ pid: 50, port: 4000 }),
			deps: {
				post: async () => ({ ok: true, pid: 50 }),
				alive: () => false,
				until: async (d) => Boolean(await d()),
			},
			pids: (profile) => (running.has(profile) ? [1] : []),
			attach: async () => fakeChrome(),
			close: async (_chrome, profile) => {
				closed.push(profile);
				return true;
			},
		});
		assert.deepEqual(result, { code: 0, daemonStopped: true, chromesQuit: ["default", "work"] });
		assert.deepEqual(closed, [profileDir(s, "default"), profileDir(s, "work")]);
	});

	it("leaves every Chrome running when asked to stop the daemon only", async () => {
		let looked = false;
		const result = await stopAll(state(), {
			serverOnly: true,
			log: () => {},
			find: async () => ({ pid: 50, port: 4000 }),
			deps: {
				post: async () => ({ ok: true }),
				alive: () => false,
				until: async (d) => Boolean(await d()),
			},
			pids: () => {
				looked = true;
				return [1];
			},
		});
		assert.deepEqual(result, { code: 0, daemonStopped: true, chromesQuit: [] });
		assert.equal(looked, false);
	});

	it("fails when the daemon does not stop, and touches no Chrome", async () => {
		const result = await stopAll(state(), {
			log: () => {},
			find: async () => ({ pid: 50, port: 4000 }),
			deps: {
				post: async () => null,
				kill: () => {},
				alive: () => true,
				until: async (d) => Boolean(await d()),
			},
			pids: () => {
				throw new Error("not reached");
			},
		});
		assert.deepEqual(result, { code: 1, daemonStopped: false, chromesQuit: [] });
	});

	it("fails for a Chrome it cannot reach or that will not quit", async () => {
		const s = state();
		createProfile(s, { id: "work" });
		const lines: Array<string> = [];
		const result = await stopAll(s, {
			log: (l) => lines.push(l),
			find: async () => null,
			pids: () => [1],
			attach: async (profile) => (profile === profileDir(s, "work") ? fakeChrome() : null),
			close: async () => false,
		});
		assert.deepEqual(result, { code: 1, daemonStopped: false, chromesQuit: [] });
		assert.ok(lines.some((l) => /without a debugging port/.test(l)));
		assert.ok(lines.some((l) => /did not quit/.test(l)));
	});
});
