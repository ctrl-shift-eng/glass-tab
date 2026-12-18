import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { TabSummary } from "../domain/browser.js";
import { RUN_LIMITS, type Run } from "../domain/pageRuns.js";
import { manifestOf } from "../domain/pluginRules.js";
import type { PageActor, PagePlugin, PluginActionContext, PluginRunResult } from "../plugin.js";
import { tempDir, tick, until } from "./fakes.test.js";
import { browserRunTabs, PageRuns, type PageRunsOptions, RunRefused } from "./pageRuns.js";
import { PluginHost } from "./pluginHost.js";

const root = tempDir("runs");
after(root.done);

function noop(): Promise<void> {
	return Promise.resolve();
}

const ACTOR: PageActor = {
	goto: noop,
	click: noop,
	fill: noop,
	upload: noop,
	waitFor: noop,
	download: () => Promise.resolve({ path: "/tmp/x", name: "x", bytes: 1 }),
};

interface FakeTab {
	url: string;
	profile: string;
	ready: boolean;
}

interface Gate {
	context: PluginActionContext;
	input: Record<string, unknown>;
	done(value?: PluginRunResult): void;
	fail(error: Error): void;
}

let dirs = 0;

/** A browser of fake tabs, a real plugin host over it, and runs; each action waits for the test to end it. */
function world(
	options: {
		plugins?: Array<Partial<PagePlugin>>;
		tabs?: Record<string, FakeTab>;
		runs?: Partial<PageRunsOptions>;
		/** A tab opened at a plugin's home: ready and on its site after this many looks. */
		loadsAfter?: number;
	} = {},
) {
	const tabs = new Map<string, FakeTab>(Object.entries(options.tabs ?? {}));
	const gates = new Map<string, Gate>();
	const closed: Array<string> = [];
	const opened: Array<string> = [];
	let looks = 0;
	let nextTab = 0;
	function action(context: PluginActionContext, input: Record<string, unknown>) {
		return new Promise<PluginRunResult | undefined>((done, fail) => {
			gates.set(context.runId, { context, input, done, fail });
		});
	}
	const plugins = (options.plugins ?? [{}]).map((extra) => {
		const plugin: PagePlugin = {
			id: "hello",
			name: "Hello",
			matches: [{ hosts: ["example.com"] }],
			actions: {
				go: {
					title: "Go",
					description: "Goes.",
					input: { fields: { text: { type: "string", title: "Text", maxLength: 300_000 } } },
					run: action,
				},
				stay: { title: "Stay", description: "Keeps its tab.", keepTabOpen: true, run: action },
			},
			...extra,
		};
		return { plugin, manifest: manifestOf(plugin, `/plugins/${plugin.id}.mjs`) };
	});
	const host = new PluginHost({
		plugins,
		tabs: {
			info(id) {
				const tab = tabs.get(id);
				if (!tab) throw new Error(`no tab ${id}`);
				return { url: tab.url, title: "", profile: tab.profile };
			},
			actor: () => ACTOR,
			evaluate: () => Promise.resolve(null),
			snapshot: () => Promise.resolve(""),
			asAgent: (_, work) => work(),
		},
		items: { saveItem: () => Promise.reject(new Error("no store")) },
		stateDir: join(root.dir, `state-${dirs}`),
		progress(runId, step, label) {
			runs.progress(runId, step, label);
		},
		log: () => {},
	});
	const logs: Array<string> = [];
	const dir = join(root.dir, `runs-${dirs++}`);
	const runs = new PageRuns(
		{
			list() {
				looks++;
				for (const [id, tab] of tabs)
					if (opened.includes(id) && !tab.ready && looks > (options.loadsAfter ?? 0)) {
						tab.ready = true;
						tab.url = "https://example.com/home";
					}
				return [...tabs].map(([id, t]) => ({ id, ...t }));
			},
			open(url, profile) {
				const id = `o${nextTab++}`;
				tabs.set(id, { url: "about:blank", profile, ready: false });
				opened.push(id);
				void url;
				return Promise.resolve(id);
			},
			close(id) {
				closed.push(id);
				tabs.delete(id);
			},
		},
		host,
		{
			dir,
			log: (line) => logs.push(line),
			pollMs: 1,
			hasProfile: (p) => p === "work",
			...options.runs,
		},
	);
	runs.boot();
	async function gate(runId: string): Promise<Gate> {
		await until(() => gates.has(runId));
		return gates.get(runId) as Gate;
	}
	return { runs, tabs, gates, gate, closed, opened, dir, logs, host };
}

const ON_SITE: FakeTab = { url: "https://example.com/", profile: "default", ready: true };

describe("page runs", () => {
	it("runs an action on the tab it was given, says its steps, and keeps it on disk", async () => {
		const w = world({ tabs: { t1: ON_SITE } });
		const started = w.runs.startRun({
			plugin: "hello",
			action: "go",
			input: { text: "hi" },
			tabId: "t1",
		});
		assert.equal(started.status, "queued");
		assert.deepEqual(started.input, { text: "hi" });
		const g = await w.gate(started.id);
		assert.equal(w.runs.getRun(started.id)?.status, "running");
		assert.equal(g.context.tabId, "t1");
		assert.deepEqual(g.input, { text: "hi" });
		g.context.progress(1, "open");
		g.context.progress(2, "read");
		assert.equal(w.runs.listRuns()[0]?.step, "2. read");
		g.done({ items: ["hello/a/b"], note: "ok" });
		const done = await w.runs.waitForRun(started.id, 1000);
		assert.equal(done.status, "completed");
		assert.deepEqual(done.result, { items: ["hello/a/b"], note: "ok" });
		assert.deepEqual(done.items, ["hello/a/b"]);
		assert.deepEqual(
			done.steps.map((s) => s.label),
			["open", "read"],
		);
		assert.ok(done.startedAt !== undefined && done.endedAt !== undefined);
		const onDisk = JSON.parse(readFileSync(join(w.dir, `${started.id}.json`), "utf8")) as Run;
		assert.equal(onDisk.status, "completed");
		assert.deepEqual(onDisk.items, ["hello/a/b"]);
		// A finished run's steps never change.
		w.runs.progress(started.id, 3, "late");
		assert.equal(w.runs.getRun(started.id)?.steps.length, 2);
	});

	it("runs a whole action with runPageAction", async () => {
		const w = world({ tabs: { t1: ON_SITE } });
		const finished = w.runs.runPageAction({ plugin: "hello", action: "go", tabId: "t1" }, 1000);
		await until(() => w.gates.size === 1);
		[...w.gates.values()][0]?.done(undefined);
		const run = await finished;
		assert.equal(run.status, "completed");
		assert.deepEqual(run.result, {});
	});

	it("takes an idle tab on the plugin's site in its profile", async () => {
		const w = world({
			tabs: {
				t1: { url: "https://other.test/", profile: "default", ready: true },
				t2: { url: "https://example.com/x", profile: "work", ready: true },
				t3: { url: "https://example.com/y", profile: "default", ready: false },
				t4: { url: "https://example.com/z", profile: "default", ready: true },
			},
		});
		const a = w.runs.startRun({ plugin: "hello", action: "go" });
		assert.equal((await w.gate(a.id)).context.tabId, "t4");
		const b = w.runs.startRun({ plugin: "hello", action: "go", profile: "work" });
		assert.equal((await w.gate(b.id)).context.tabId, "t2");
		assert.equal(w.runs.getRun(b.id)?.openedTab, false);
	});

	it("opens a tab at the plugin's home, waits for it, and closes it once done", async () => {
		const w = world({ plugins: [{ home: "https://example.com/home" }], loadsAfter: 3 });
		const run = w.runs.startRun({ plugin: "hello", action: "go" });
		const g = await w.gate(run.id);
		assert.equal(g.context.tabId, "o0");
		assert.equal(w.runs.getRun(run.id)?.openedTab, true);
		g.done({});
		await w.runs.waitForRun(run.id, 1000);
		assert.deepEqual(w.closed, ["o0"]);
	});

	it("keeps a tab it opened for an action that keeps its tab, and after a failure", async () => {
		const w = world({ plugins: [{ home: "https://example.com/home" }] });
		const kept = w.runs.startRun({ plugin: "hello", action: "stay" });
		(await w.gate(kept.id)).done({});
		await w.runs.waitForRun(kept.id, 1000);
		const failing = w.runs.startRun({ plugin: "hello", action: "go" });
		(await w.gate(failing.id)).fail(new Error("the button was not there"));
		const failed = await w.runs.waitForRun(failing.id, 1000);
		assert.equal(failed.status, "failed");
		assert.equal(failed.reason, "the button was not there");
		assert.deepEqual(w.closed, []);
		assert.ok(w.logs.some((l) => l.includes("failed: the button was not there")));
	});

	it("fails when no tab is on the site and the plugin names no home", async () => {
		const w = world({
			tabs: { t1: { url: "https://other.test/", profile: "default", ready: true } },
		});
		const run = await w.runs.runPageAction({ plugin: "hello", action: "go" }, 1000);
		assert.equal(run.status, "failed");
		assert.match(run.reason ?? "", /no tab in profile default is on a page Hello runs on/);
	});

	it("fails when a tab it opened never reaches the site", async () => {
		const w = world({
			plugins: [{ home: "https://example.com/home" }],
			loadsAfter: 1_000_000,
			runs: { pageStartMs: 20 },
		});
		const run = await w.runs.runPageAction({ plugin: "hello", action: "go" }, 1000);
		assert.equal(run.status, "failed");
		assert.match(run.reason ?? "", /did not reach a page Hello runs on/);
	});

	it("fails on the given tab when it is not on the plugin's site", async () => {
		const w = world({
			tabs: { t1: { url: "https://other.test/", profile: "default", ready: true } },
		});
		const run = await w.runs.runPageAction({ plugin: "hello", action: "go", tabId: "t1" }, 1000);
		assert.equal(run.status, "failed");
		assert.match(run.reason ?? "", /tab t1 is not on a page Hello runs on/);
	});

	it("runs a plugin's runs up to its page cap per profile; the rest wait their turn", async () => {
		const w = world({
			tabs: {
				t1: ON_SITE,
				t2: { ...ON_SITE },
				t3: { ...ON_SITE },
				w1: { ...ON_SITE, profile: "work" },
			},
		});
		const a = w.runs.startRun({ plugin: "hello", action: "go" });
		const b = w.runs.startRun({ plugin: "hello", action: "go" });
		const c = w.runs.startRun({ plugin: "hello", action: "go", profile: "work" });
		await w.gate(a.id);
		await w.gate(c.id);
		await tick(20);
		assert.equal(w.gates.has(b.id), false);
		assert.equal(w.runs.getRun(b.id)?.status, "queued");
		w.gates.get(a.id)?.done({});
		const gb = await w.gate(b.id);
		assert.equal(gb.context.tabId, "t1");
	});

	it("runs a plugin's runs side by side up to a higher cap", async () => {
		const w = world({ plugins: [{ pageCap: 2 }], tabs: { t1: ON_SITE, t2: { ...ON_SITE } } });
		const a = w.runs.startRun({ plugin: "hello", action: "go" });
		const b = w.runs.startRun({ plugin: "hello", action: "go" });
		const [ga, gb] = [await w.gate(a.id), await w.gate(b.id)];
		assert.notEqual(ga.context.tabId, gb.context.tabId);
	});

	it("makes a run given a busy tab wait for it", async () => {
		const w = world({ plugins: [{ pageCap: 3 }], tabs: { t1: ON_SITE } });
		const a = w.runs.startRun({ plugin: "hello", action: "go", tabId: "t1" });
		const b = w.runs.startRun({ plugin: "hello", action: "go", tabId: "t1" });
		await w.gate(a.id);
		await tick(20);
		assert.equal(w.gates.has(b.id), false);
		w.gates.get(a.id)?.done({});
		await w.gate(b.id);
	});

	it("cancels a queued run before it starts", async () => {
		const w = world({ tabs: { t1: ON_SITE } });
		const a = w.runs.startRun({ plugin: "hello", action: "go" });
		const b = w.runs.startRun({ plugin: "hello", action: "go" });
		await w.gate(a.id);
		const cancelled = w.runs.cancelRun(b.id);
		assert.equal(cancelled.status, "cancelled");
		assert.equal(cancelled.reason, "cancelled");
		w.gates.get(a.id)?.done({});
		await w.runs.settled();
		assert.equal(w.gates.has(b.id), false);
		// A finished run is answered as it is.
		assert.equal(w.runs.cancelRun(a.id).status, "completed");
		assert.throws(() => w.runs.cancelRun("rmissing1"), RunRefused);
	});

	it("cancels a running run at once, and holds its tab until the action stops", async () => {
		const w = world({ tabs: { t1: ON_SITE } });
		const a = w.runs.startRun({ plugin: "hello", action: "go", tabId: "t1" });
		const ga = await w.gate(a.id);
		const waiting = w.runs.waitForRun(a.id, 5000);
		const cancelled = w.runs.cancelRun(a.id, "the agent changed its mind");
		assert.equal(cancelled.status, "cancelled");
		assert.equal(cancelled.reason, "the agent changed its mind");
		assert.equal((await waiting).status, "cancelled");
		assert.equal(ga.context.signal.aborted, true);
		const b = w.runs.startRun({ plugin: "hello", action: "go", tabId: "t1" });
		await tick(20);
		assert.equal(w.gates.has(b.id), false);
		// The action ends late: its result is not taken, and the tab is free.
		ga.done({ note: "late" });
		await w.gate(b.id);
		const after = w.runs.getRun(a.id);
		assert.equal(after?.status, "cancelled");
		assert.equal(after?.result, undefined);
	});

	it("fails a run whose action takes too long, and tells the action to stop", async () => {
		const w = world({ tabs: { t1: ON_SITE }, runs: { actionMs: 20 } });
		const a = w.runs.startRun({ plugin: "hello", action: "go" });
		const g = await w.gate(a.id);
		const run = await w.runs.waitForRun(a.id, 1000);
		assert.equal(run.status, "failed");
		assert.match(run.reason ?? "", /took longer than 0s and was stopped/);
		assert.equal(g.context.signal.aborted, true);
		g.fail(new Error("stopped"));
		await w.runs.settled();
		assert.equal(w.runs.getRun(a.id)?.reason?.includes("took longer"), true);
	});

	it("refuses a request it cannot start, recording nothing", () => {
		const w = world({ tabs: { t1: ON_SITE, w1: { ...ON_SITE, profile: "work" } } });
		const cases: Array<[Parameters<PageRuns["startRun"]>[0], RegExp]> = [
			[{ plugin: "nope", action: "go" }, /no page plugin nope is loaded/],
			[{ plugin: "hello", action: "nope" }, /hello has no action nope/],
			[{ plugin: "hello", action: "go", input: { text: 1 } }, /input: text: must be text/],
			[
				{ plugin: "hello", action: "go", input: { text: "x".repeat(RUN_LIMITS.input) } },
				/input is over/,
			],
			[{ plugin: "hello", action: "go", tabId: "../x" }, /not a tab id/],
			[{ plugin: "hello", action: "go", tabId: "zz9" }, /no tab zz9/],
			[
				{ plugin: "hello", action: "go", tabId: "w1", profile: "default" },
				/in profile work, not default/,
			],
			[{ plugin: "hello", action: "go", profile: "ghost" }, /no profile ghost/],
		];
		for (const [request, error] of cases)
			assert.throws(
				() => w.runs.startRun(request),
				(e: unknown) => e instanceof RunRefused && error.test(e.message),
				String(error),
			);
		assert.deepEqual(w.runs.listRuns(), []);
		assert.equal(existsSync(w.dir), false);
	});

	it("takes the given tab's profile", async () => {
		const w = world({ tabs: { w1: { ...ON_SITE, profile: "work" } } });
		const run = w.runs.startRun({ plugin: "hello", action: "go", tabId: "w1" });
		assert.equal(run.profile, "work");
		(await w.gate(run.id)).done({});
	});

	it("answers a wait with the run as it is once the wait is over, and refuses an unknown run", async () => {
		const w = world({ tabs: { t1: ON_SITE } });
		const run = w.runs.startRun({ plugin: "hello", action: "go" });
		await w.gate(run.id);
		assert.equal((await w.runs.waitForRun(run.id, 10)).status, "running");
		await assert.rejects(w.runs.waitForRun("rnone123"), RunRefused);
		assert.equal(w.runs.getRun("rnone123"), null);
	});

	it("lists runs newest first, filtered", async () => {
		let clock = 1000;
		const w = world({ tabs: { t1: ON_SITE }, runs: { now: () => clock++ } });
		const a = await w.runs
			.runPageAction({ plugin: "hello", action: "go", input: { text: "a" } }, 5)
			.then(async (r) => {
				w.gates.get(r.id)?.done({});
				return w.runs.waitForRun(r.id, 1000);
			});
		const b = w.runs.startRun({ plugin: "hello", action: "go", tabId: "t1" });
		await w.gate(b.id);
		assert.deepEqual(
			w.runs.listRuns().map((r) => r.id),
			[b.id, a.id],
		);
		assert.deepEqual(
			w.runs.listRuns({ status: "completed" }).map((r) => r.id),
			[a.id],
		);
		assert.deepEqual(
			w.runs.listRuns({ tabId: "t1", limit: 1 }).map((r) => r.id),
			[b.id],
		);
		assert.deepEqual(w.runs.listRuns({ plugin: "other" }), []);
		assert.equal("input" in (w.runs.listRuns()[0] ?? {}), false);
	});

	it("cancels everything when it stops, and refuses new runs", async () => {
		const w = world({ tabs: { t1: ON_SITE } });
		const a = w.runs.startRun({ plugin: "hello", action: "go" });
		const b = w.runs.startRun({ plugin: "hello", action: "go" });
		const g = await w.gate(a.id);
		const stopping = w.runs.dispose();
		g.done({});
		await stopping;
		assert.equal(w.runs.getRun(a.id)?.status, "cancelled");
		assert.equal(w.runs.getRun(b.id)?.status, "cancelled");
		assert.throws(() => w.runs.startRun({ plugin: "hello", action: "go" }), /stopping/);
	});
});

describe("runs read back at start", () => {
	function stored(dir: string, run: Partial<Run> & { id: string }): void {
		mkdirSync(dir, { recursive: true });
		const whole: Run = {
			plugin: "hello",
			action: "go",
			input: {},
			status: "completed",
			profile: "default",
			openedTab: false,
			steps: [],
			items: [],
			createdAt: 1,
			...run,
		};
		writeFileSync(join(dir, `${run.id}.json`), JSON.stringify(whole));
	}

	it("marks runs the last daemon left unfinished as failed, keeps finished ones, skips the rest", () => {
		const first = world();
		stored(first.dir, { id: "rdone0001", status: "completed", createdAt: 1 });
		stored(first.dir, { id: "rrun00001", status: "running", createdAt: 2 });
		stored(first.dir, { id: "rqueue001", status: "queued", createdAt: 3 });
		writeFileSync(join(first.dir, "rbroken01.json"), "{");
		stored(first.dir, { id: "rnamed001", createdAt: 4 });
		writeFileSync(
			join(first.dir, "rother001.json"),
			readFileSync(join(first.dir, "rnamed001.json")),
		);
		writeFileSync(join(first.dir, "notes.txt"), "x");
		const logs: Array<string> = [];
		const runs = new PageRuns(
			{ list: () => [], open: () => Promise.reject(new Error("no")), close() {} },
			first.host,
			{ dir: first.dir, log: (l) => logs.push(l), now: () => 99 },
		);
		runs.boot();
		assert.equal(runs.getRun("rdone0001")?.status, "completed");
		for (const id of ["rrun00001", "rqueue001"]) {
			const run = runs.getRun(id);
			assert.equal(run?.status, "failed");
			assert.match(run?.reason ?? "", /GlassTab restarted/);
			assert.equal(run?.endedAt, 99);
			const onDisk = JSON.parse(readFileSync(join(first.dir, `${id}.json`), "utf8")) as Run;
			assert.equal(onDisk.status, "failed");
		}
		assert.equal(runs.getRun("rother001"), null);
		assert.equal(runs.listRuns().length, 4);
		assert.ok(logs.some((l) => l.includes("rbroken01.json is not a run")));
		assert.ok(logs.some((l) => l.includes("2 left by the last start marked failed")));
	});

	it("keeps only the newest finished runs", () => {
		const w = world();
		for (let i = 0; i < RUN_LIMITS.kept + 3; i++)
			stored(w.dir, { id: `rkeep${String(i).padStart(4, "0")}`, createdAt: i });
		const runs = new PageRuns(
			{ list: () => [], open: () => Promise.reject(new Error("no")), close() {} },
			w.host,
			{ dir: w.dir, log: () => {} },
		);
		runs.boot();
		assert.equal(runs.getRun("rkeep0000"), null);
		assert.equal(runs.getRun("rkeep0003")?.status, "completed");
		assert.equal(readdirSync(w.dir).length, RUN_LIMITS.kept);
	});
});

describe("the browser run tabs", () => {
	it("lists tabs as ready once attached and loaded, opens in a profile, and closes", async () => {
		const opened: Array<[string, unknown]> = [];
		const closed: Array<string> = [];
		function summary(id: string, attached: boolean, loading: boolean): TabSummary {
			return {
				id,
				profile: "default",
				url: "https://example.com/",
				title: "",
				loading,
				focused: false,
				attached,
			};
		}
		const tabs = browserRunTabs({
			list: () => [summary("a", true, false), summary("b", true, true), summary("c", false, false)],
			open(url: string, options?: unknown) {
				opened.push([url, options]);
				return Promise.resolve(summary("n", true, false));
			},
			close(id: string) {
				closed.push(id);
			},
		} as never);
		assert.deepEqual(
			tabs.list().map((t) => [t.id, t.ready]),
			[
				["a", true],
				["b", false],
				["c", false],
			],
		);
		assert.equal(await tabs.open("https://example.com/", "work"), "n");
		assert.deepEqual(opened, [["https://example.com/", { profile: "work" }]]);
		tabs.close("a");
		assert.deepEqual(closed, ["a"]);
	});
});
