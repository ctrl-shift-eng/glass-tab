import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tick } from "./fakes.test.js";
import { Relauncher, type RelaunchOptions } from "./relaunch.js";

function relauncher(overrides: Partial<RelaunchOptions> = {}) {
	const gaveUp: Array<string> = [];
	let now = 0;
	let starts = 0;
	const r = new Relauncher({
		start: async () => {
			starts++;
			return true;
		},
		giveUp: (why) => gaveUp.push(why),
		log: () => {},
		sleep: async () => {},
		now: () => now,
		...overrides,
	});
	return {
		r,
		gaveUp,
		starts: () => starts,
		advance(ms: number) {
			now += ms;
		},
	};
}

describe("Relauncher", () => {
	it("starts Chrome again once per going-away, one relaunch at a time", async () => {
		const t = relauncher();
		t.r.wentAway();
		t.r.wentAway();
		assert.ok(t.r.running);
		await t.r.running;
		assert.equal(t.starts(), 1);
		assert.equal(t.r.running, null);
	});

	it("gives up past the limit of goings-away in the window", async () => {
		const t = relauncher({ limit: 2, windowMs: 60_000 });
		for (let i = 0; i < 3; i++) {
			t.r.wentAway();
			await t.r.running;
		}
		assert.equal(t.gaveUp.length, 1);
		assert.match(t.gaveUp[0] ?? "", /went away 3 times/);
		t.r.wentAway();
		assert.equal(t.gaveUp.length, 1);
	});

	it("forgets goings-away older than the window", async () => {
		const t = relauncher({ limit: 2, windowMs: 1000 });
		for (let i = 0; i < 5; i++) {
			t.r.wentAway();
			await t.r.running;
			t.advance(2000);
		}
		assert.deepEqual(t.gaveUp, []);
	});

	it("gives up after failed starts in a row", async () => {
		let tries = 0;
		const t = relauncher({
			tries: 3,
			start: async () => {
				tries++;
				throw new Error("no Chrome");
			},
		});
		t.r.wentAway();
		await t.r.running;
		assert.equal(tries, 3);
		assert.match(t.gaveUp[0] ?? "", /did not start 3 times in a row/);
	});

	it("starts nothing once stopped", async () => {
		const t = relauncher();
		t.r.stop();
		t.r.wentAway();
		await tick();
		assert.equal(t.starts(), 0);
	});
});
