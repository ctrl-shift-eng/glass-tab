import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	canMove,
	idleTab,
	isFinished,
	isRunId,
	newRunId,
	parseRun,
	RUN_LIMITS,
	type Run,
	runDetail,
	runReason,
	runSummary,
	startable,
	withStep,
} from "./pageRuns.js";

function run(change: Partial<Run> = {}): Run {
	return {
		id: "rabc1234",
		plugin: "hello",
		action: "go",
		input: {},
		status: "queued",
		profile: "default",
		openedTab: false,
		steps: [],
		items: [],
		createdAt: 1000,
		...change,
	};
}

describe("run statuses", () => {
	it("moves forward only, and never out of a finished status", () => {
		assert.ok(canMove("queued", "running"));
		assert.ok(canMove("queued", "cancelled"));
		assert.ok(canMove("running", "completed"));
		assert.ok(canMove("running", "failed"));
		assert.ok(!canMove("running", "queued"));
		assert.ok(!canMove("queued", "completed"));
		for (const done of ["completed", "failed", "cancelled"] as const) {
			assert.ok(isFinished(done));
			assert.ok(!canMove(done, "running"));
			assert.ok(!canMove(done, "failed"));
		}
		assert.ok(!isFinished("running"));
	});
});

describe("run ids", () => {
	it("are r, the time, and a random tail", () => {
		const id = newRunId(5000, new Uint8Array([0, 1, 35, 36, 71]));
		assert.equal(id, `r${(5000).toString(36)}01z0z`);
		assert.ok(isRunId(id));
		assert.ok(!isRunId("../x"));
		assert.ok(!isRunId("R123456"));
	});
});

describe("projections", () => {
	it("summarizes a run without its input or result", () => {
		const r = run({
			status: "running",
			tabId: "t1",
			input: { query: "x" },
			startedAt: 2000,
			steps: [
				{ n: 1, label: "open", at: 2000 },
				{ n: 2, label: "read", at: 2100 },
			],
			items: ["hello/a/b"],
		});
		const summary = runSummary(r, 2500);
		assert.deepEqual(summary, {
			id: "rabc1234",
			plugin: "hello",
			action: "go",
			status: "running",
			profile: "default",
			tabId: "t1",
			step: "2. read",
			items: 1,
			createdAt: 1000,
			durationMs: 500,
		});
		assert.equal("input" in summary, false);
	});

	it("gives a copy of a run in full", () => {
		const r = run({ result: { items: ["a/b/c"] } });
		const detail = runDetail(r);
		assert.deepEqual(detail, r);
		detail.steps.push({ n: 1, label: "x", at: 0 });
		assert.equal(r.steps.length, 0);
	});

	it("keeps steps and reasons within their limits", () => {
		let steps = withStep([], { n: 1, label: "x".repeat(500), at: 0 });
		assert.equal(steps[0]?.label.length, RUN_LIMITS.label);
		for (let n = 2; n <= RUN_LIMITS.steps + 5; n++)
			steps = withStep(steps, { n, label: "s", at: n });
		assert.equal(steps.length, RUN_LIMITS.steps);
		assert.equal(steps.at(-1)?.n, RUN_LIMITS.steps + 5);
		assert.equal(runReason("y".repeat(5000)).length, RUN_LIMITS.reason);
	});
});

describe("taking tabs and turns", () => {
	const tabs = [
		{ id: "a", url: "https://example.com/", profile: "default" },
		{ id: "b", url: "https://other.test/", profile: "default" },
		{ id: "c", url: "https://example.com/x", profile: "work" },
	];
	const onExample = (url: string) => url.startsWith("https://example.com/");

	it("takes an idle tab in the run's profile on the plugin's site", () => {
		assert.equal(idleTab(tabs, "default", onExample, new Set())?.id, "a");
		assert.equal(idleTab(tabs, "default", onExample, new Set(["a"])), null);
		assert.equal(idleTab(tabs, "work", onExample, new Set())?.id, "c");
	});

	it("starts queued runs oldest first, up to each plugin's cap per profile", () => {
		const queued = [
			run({ id: "r3", createdAt: 3 }),
			run({ id: "r1", createdAt: 1 }),
			run({ id: "r2", createdAt: 2 }),
			run({ id: "r4", createdAt: 4, profile: "work" }),
			run({ id: "r5", createdAt: 5, plugin: "other" }),
		];
		const caps: Record<string, number> = { hello: 2, other: 1 };
		const ids = (list: Array<Run>) => list.map((r) => r.id);
		assert.deepEqual(ids(startable(queued, [], (p) => caps[p] ?? 1)), ["r1", "r2", "r4", "r5"]);
		assert.deepEqual(
			ids(startable(queued, [{ plugin: "hello", profile: "default" }], (p) => caps[p] ?? 1)),
			["r1", "r4", "r5"],
		);
	});
});

describe("reading runs back", () => {
	it("takes a whole run and refuses anything else", () => {
		assert.deepEqual(parseRun(run()), run());
		assert.equal(parseRun(null), null);
		assert.equal(parseRun({ ...run(), id: "../x" }), null);
		assert.equal(parseRun({ ...run(), status: "done" }), null);
		assert.equal(parseRun({ ...run(), steps: undefined }), null);
		assert.equal(parseRun({ ...run(), input: [] }), null);
	});
});
