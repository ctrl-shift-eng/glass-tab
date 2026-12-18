import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BrowserError } from "../domain/browser.js";
import type { RunningChrome } from "./chrome.js";
import { FakeChrome, tempDir, tick, until } from "./fakes.test.js";
import {
	explainStoppedTab,
	PROFILE_IDLE_MS,
	ProfileChromes,
	type ProfileChromesOptions,
	type ProfileStatus,
} from "./profileChromes.js";
import { createProfile, DEFAULT_PROFILE, profileDir } from "./profiles.js";

const root = tempDir("profile-chromes");
after(root.done);
let n = 0;

interface Harness {
	chromes: ProfileChromes;
	state: string;
	browsers: Map<string, FakeChrome>;
	started: Array<string>;
	closed: Array<string>;
	connected: Array<string>;
	changes: Array<ProfileStatus>;
	fatal: Array<string>;
	clock: { now: number };
}

function harness(overrides: Partial<ProfileChromesOptions> = {}): Harness {
	const state = join(root.dir, `state-${++n}`);
	createProfile(state, { id: "work" });
	createProfile(state, { id: "test" });
	const browsers = new Map<string, FakeChrome>();
	const started: Array<string> = [];
	const closed: Array<string> = [];
	const connected: Array<string> = [];
	const fatal: Array<string> = [];
	const clock = { now: 1_000_000 };
	let port = 9000;
	const chromes = new ProfileChromes({
		state,
		async start(id, dir) {
			started.push(`${id}:${dir === profileDir(state, id) ? "dir" : dir}`);
			const fake = new FakeChrome(id);
			browsers.set(id, fake);
			return { cdp: fake.cdp, port: ++port, launched: true } satisfies RunningChrome;
		},
		async connect(id) {
			connected.push(id);
		},
		fatal: (why) => fatal.push(why),
		log: () => {},
		async close(chrome) {
			closed.push(String(chrome.port));
			chrome.cdp.close();
			return true;
		},
		running: () => false,
		now: () => clock.now,
		relaunch: { sleep: async () => {}, firstDelayMs: 0, retryMs: 0 },
		...overrides,
	});
	const changes: Array<ProfileStatus> = [];
	chromes.onChange((status) => changes.push(status));
	return { chromes, state, browsers, started, closed, connected, changes, fatal, clock };
}

describe("ProfileChromes", () => {
	it("boots the default profile and lists every profile's state", async () => {
		const h = harness();
		await h.chromes.boot();
		assert.deepEqual(h.started, ["default:dir"]);
		assert.deepEqual(h.connected, [DEFAULT_PROFILE]);
		const status = h.chromes.status();
		assert.deepEqual(
			status.map((s) => [s.id, s.state]),
			[
				[DEFAULT_PROFILE, "running"],
				["work", "stopped"],
				["test", "stopped"],
			],
		);
		assert.equal(status[0]?.port, 9001);
		assert.deepEqual(
			h.changes.map((c) => `${c.id}:${c.state}`),
			["default:starting", "default:running"],
		);
	});

	it("attaches at boot to an extra profile whose Chrome still runs", async () => {
		const h = harness({ running: (dir) => dir.includes(`${join("profiles", "work")}`) });
		await h.chromes.boot();
		assert.deepEqual(h.started.sort(), ["default:dir", "work:dir"]);
		assert.equal(h.chromes.statusOf("work").state, "running");
		assert.equal(h.chromes.statusOf("test").state, "stopped");
	});

	it("starts an extra profile once, even when asked twice at once", async () => {
		const h = harness();
		const [a, b] = await Promise.all([h.chromes.ensure("work"), h.chromes.start("work")]);
		assert.equal(a, b);
		assert.deepEqual(h.started, ["work:dir"]);
		assert.equal(h.chromes.chrome("work"), a);
	});

	it("refuses an unknown profile", async () => {
		const h = harness();
		await assert.rejects(
			h.chromes.ensure("nope"),
			(e: unknown) => e instanceof BrowserError && e.code === "profile-not-found",
		);
	});

	it("stops an extra profile by hand, says why, and starts it anew when asked", async () => {
		const h = harness();
		await h.chromes.ensure("work");
		assert.equal(await h.chromes.stop("work"), true);
		assert.equal(h.chromes.statusOf("work").state, "stopped");
		assert.equal(h.chromes.stopReason("work"), "manual");
		assert.equal(h.chromes.statusOf("work").stopReason, "manual");
		assert.equal(h.closed.length, 1);
		await h.chromes.ensure("work");
		assert.equal(h.chromes.stopReason("work"), null);
		assert.equal(h.started.length, 2);
	});

	it("never stops the default profile on its own", async () => {
		const h = harness();
		await h.chromes.boot();
		await assert.rejects(h.chromes.stop(DEFAULT_PROFILE), /stops only with the daemon/);
	});

	it("stops an extra profile after 30 idle minutes, and keeps one in use", async () => {
		const h = harness();
		await h.chromes.boot();
		await h.chromes.ensure("work");
		await h.chromes.ensure("test");
		assert.equal(PROFILE_IDLE_MS, 30 * 60 * 1000);
		h.clock.now += PROFILE_IDLE_MS - 1;
		assert.deepEqual(await h.chromes.stopIdle(), []);
		h.chromes.touch("test");
		h.clock.now += 1;
		assert.deepEqual(await h.chromes.stopIdle((id) => id === "never"), ["work"]);
		assert.equal(h.chromes.stopReason("work"), "idle");
		assert.equal(h.chromes.statusOf("test").state, "running");
		h.clock.now += PROFILE_IDLE_MS;
		// A profile with something on its tabs counts as used now.
		assert.deepEqual(await h.chromes.stopIdle((id) => id === "test"), []);
		h.clock.now += PROFILE_IDLE_MS - 1;
		assert.deepEqual(await h.chromes.stopIdle(), []);
		h.clock.now += 1;
		assert.deepEqual(await h.chromes.stopIdle(), ["test"]);
		assert.equal(h.chromes.statusOf(DEFAULT_PROFILE).state, "running");
	});

	it("runs the idle check on a timer that can be stopped", async () => {
		const h = harness({ idleMs: 0 });
		await h.chromes.ensure("work");
		const stop = h.chromes.startIdleTimer(() => false, 5);
		await until(() => h.chromes.statusOf("work").state === "stopped");
		stop();
		assert.equal(h.chromes.stopReason("work"), "idle");
	});

	it("leaves an extra profile stopped when its Chrome goes away", async () => {
		const h = harness();
		await h.chromes.ensure("work");
		h.browsers.get("work")?.quit();
		assert.equal(h.chromes.statusOf("work").state, "stopped");
		assert.equal(h.chromes.stopReason("work"), "exited");
		await tick();
		assert.equal(h.started.length, 1);
	});

	it("starts the default profile's Chrome again when it goes away", async () => {
		const h = harness();
		await h.chromes.boot();
		h.browsers.get(DEFAULT_PROFILE)?.quit();
		await until(
			() => h.started.length === 2 && h.chromes.statusOf(DEFAULT_PROFILE).state === "running",
		);
		assert.deepEqual(h.fatal, []);
	});

	it("calls fatal when the default profile's relaunch gives up", async () => {
		let starts = 0;
		const h = harness({
			relaunch: { sleep: async () => {}, tries: 2, firstDelayMs: 0, retryMs: 0 },
		});
		await h.chromes.boot();
		const original = h.browsers.get(DEFAULT_PROFILE);
		// From now on, starting fails.
		(h.chromes as unknown as { options: ProfileChromesOptions }).options.start = async () => {
			starts++;
			throw new Error("no Chrome");
		};
		original?.quit();
		await until(() => h.fatal.length === 1);
		assert.equal(starts, 2);
		assert.equal(h.chromes.statusOf(DEFAULT_PROFILE).state, "error");
		await assert.rejects(h.chromes.ensure(DEFAULT_PROFILE), /Chrome is not running/);
	});

	it("puts a profile whose start fails in error, and tries again when asked", async () => {
		let fail = true;
		const h = harness();
		const options = (h.chromes as unknown as { options: ProfileChromesOptions }).options;
		const start = options.start;
		options.start = async (id, dir) => {
			if (fail) throw new Error("Chrome refused");
			return start(id, dir);
		};
		await assert.rejects(h.chromes.ensure("work"), /Chrome refused/);
		assert.deepEqual(h.chromes.statusOf("work"), {
			id: "work",
			state: "error",
			error: "Chrome refused",
			port: null,
			usedAt: h.clock.now,
		});
		fail = false;
		await h.chromes.ensure("work");
		assert.equal(h.chromes.statusOf("work").state, "running");
	});

	it("quits a Chrome that started after its profile was stopped", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const h = harness({ settleMs: 10 });
		const options = (h.chromes as unknown as { options: ProfileChromesOptions }).options;
		const start = options.start;
		options.start = async (id, dir) => {
			await gate;
			return start(id, dir);
		};
		const pending = h.chromes.ensure("work");
		assert.equal(await h.chromes.stop("work"), true);
		release();
		await assert.rejects(pending, /stopped while its Chrome started/);
		assert.equal(h.closed.length, 1);
		assert.equal(h.chromes.statusOf("work").state, "stopped");
		assert.deepEqual(h.connected, []);
	});

	it("lets go of every Chrome, or quits them all, when the daemon stops", async () => {
		const keep = harness();
		await keep.chromes.boot();
		await keep.chromes.ensure("work");
		await keep.chromes.settle();
		assert.deepEqual(await keep.chromes.release(false), []);
		assert.deepEqual(keep.closed, []);
		await assert.rejects(keep.chromes.ensure("work"), /daemon is stopping/);

		const quit = harness();
		await quit.chromes.boot();
		await quit.chromes.ensure("work");
		await quit.chromes.settle();
		assert.deepEqual(await quit.chromes.release(true), []);
		assert.equal(quit.closed.length, 2);
	});
});

describe("explainStoppedTab", () => {
	const look = {
		profileOf: (tab: string) => (tab === "t1" ? "work" : tab === "t0" ? DEFAULT_PROFILE : null),
		state: () => "stopped" as const,
		reason: () => "idle" as const,
	};

	it("says how to bring a stopped profile's tab back", () => {
		const error = explainStoppedTab("t1", new BrowserError("detached", "gone"), look);
		assert.ok(error instanceof BrowserError);
		assert.equal(error.code, "detached");
		assert.match(error.message, /profile work is stopped \(idle\); start_profile work/);
	});

	it("leaves other errors and the default profile's tabs as they are", () => {
		const other = new BrowserError("timeout", "slow");
		assert.equal(explainStoppedTab("t1", other, look), other);
		const detached = new BrowserError("detached", "gone");
		assert.equal(explainStoppedTab("t0", detached, look), detached);
		assert.equal(explainStoppedTab("t9", detached, look), detached);
	});
});
