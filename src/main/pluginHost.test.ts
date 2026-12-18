import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { manifestOf } from "../domain/pluginRules.js";
import type { CapturedItemInput, PageActor, PagePlugin, PluginActionContext } from "../plugin.js";
import { tempDir } from "./fakes.test.js";
import { FakePort } from "./pageFakes.test.js";
import {
	browserTabPort,
	type ControlsForPlugins,
	cleanResult,
	PluginActionError,
	PluginHost,
	type PluginTabPort,
	pluginStateFile,
	pluginStates,
	type TabsForPlugins,
} from "./pluginHost.js";

const root = tempDir("host");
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

function fakeTabs(urls: Record<string, string>) {
	const calls: Array<string> = [];
	const port: PluginTabPort = {
		info(tabId) {
			const url = urls[tabId];
			if (url === undefined) throw new Error(`no tab ${tabId}`);
			return { url, title: `Title of ${tabId}`, profile: tabId === "w1" ? "work" : "default" };
		},
		actor(tabId) {
			calls.push(`actor ${tabId}`);
			return ACTOR;
		},
		evaluate(tabId, expression) {
			calls.push(`evaluate ${tabId} ${expression}`);
			return Promise.resolve({ title: "Page" });
		},
		snapshot(tabId) {
			calls.push(`snapshot ${tabId}`);
			return Promise.resolve('- heading "Page" [ref=a1]');
		},
		async asAgent(tabId, work) {
			calls.push(`agent ${tabId}`);
			return work();
		},
	};
	return { port, calls };
}

let hosts = 0;
function fakeItems() {
	let saves = 0;
	const saved: Array<{ plugin: string; item: CapturedItemInput; profile?: string }> = [];
	return {
		saved,
		saveItem(plugin: string, item: CapturedItemInput, profile?: string) {
			saved.push({ plugin, item, ...(profile ? { profile } : {}) });
			const id = `${plugin}/default/i${saves++}`;
			return Promise.resolve({ id, dir: "/items", files: [] });
		},
	};
}

function plugin(
	run: (context: PluginActionContext, input: Record<string, unknown>) => Promise<unknown>,
	extra: Partial<PagePlugin> = {},
): PagePlugin {
	return {
		id: "hello",
		name: "Hello",
		actions: {
			go: {
				title: "Go",
				description: "Goes.",
				input: { fields: { n: { type: "number", title: "N", default: 1 } } },
				run: run as PagePlugin["actions"][string]["run"],
			},
		},
		...extra,
	};
}

function host(p: PagePlugin, urls: Record<string, string> = { t1: "https://example.com/" }) {
	const tabs = fakeTabs(urls);
	const items = fakeItems();
	const progress: Array<string> = [];
	const logs: Array<string> = [];
	const h = new PluginHost({
		plugins: [{ plugin: p, manifest: manifestOf(p, "/plugins/hello.mjs") }],
		diagnostics: [{ level: "warning", source: "/plugins/x", message: "a note" }],
		tabs: tabs.port,
		items,
		stateDir: join(root.dir, `state-${hosts++}`),
		progress(runId, step, label) {
			progress.push(`${runId} ${step} ${label}`);
		},
		log(line) {
			logs.push(line);
		},
	});
	return { h, tabs, items, progress, logs };
}

describe("the plugin host", () => {
	it("lists plugins, actions and diagnostics", () => {
		const { h } = host(
			plugin(() => Promise.resolve({}), { matches: [{ hosts: ["example.com"] }] }),
		);
		assert.deepEqual(
			h.listPlugins().map((p) => p.id),
			["hello"],
		);
		assert.equal(h.getPlugin("hello")?.manifest.name, "Hello");
		assert.equal(h.getPlugin("nope"), undefined);
		const [action] = h.listActions();
		assert.equal(action?.plugin, "hello");
		assert.equal(action?.action, "go");
		assert.deepEqual(action?.inputHelp, ["n (number): N."]);
		assert.equal(h.listActions("https://example.com/a").length, 1);
		assert.equal(h.listActions("https://other.test/").length, 0);
		assert.ok(h.matches("hello", "https://example.com/"));
		assert.ok(!h.matches("nope", "https://example.com/"));
		assert.deepEqual(h.getDiagnostics(), [
			{ level: "warning", source: "/plugins/x", message: "a note" },
		]);
	});

	it("starts with no plugins when none are loaded", async () => {
		const empty = await PluginHost.load({
			home: join(root.dir, "no-plugins-home"),
			tabs: fakeTabs({}).port,
			items: fakeItems(),
			log: () => {},
		});
		assert.deepEqual(empty.listPlugins(), []);
		assert.deepEqual(empty.listActions(), []);
		assert.deepEqual(empty.getDiagnostics(), []);
	});

	it("runs an action with a context of its own, and gathers the items it saved", async () => {
		let seen: PluginActionContext | undefined;
		let given: Record<string, unknown> = {};
		const { h, tabs, items, progress, logs } = host(
			plugin(async (context, input) => {
				seen = context;
				given = input;
				context.progress(1, "read");
				const page = await context.page.evaluate("document.title");
				const outline = await context.page.snapshot();
				const kept = await context.items.save({
					kind: "files",
					title: "T",
					files: [{ path: "a.txt", text: "a" }],
				});
				context.log("done");
				context.state.save({ count: 1 });
				return { page, outline, items: ["other/x/y", kept.id], note: "ok" };
			}),
		);
		const outcome = await h.runAction({
			tabId: "t1",
			plugin: "hello",
			action: "go",
			input: {},
			runId: "r1",
		});
		assert.deepEqual(given, { n: 1 });
		assert.equal(seen?.plugin, "hello");
		assert.equal(seen?.action, "go");
		assert.equal(seen?.runId, "r1");
		assert.equal(seen?.tabId, "t1");
		assert.equal(seen?.profile, "default");
		assert.equal(seen?.url(), "https://example.com/");
		assert.equal(seen?.title(), "Title of t1");
		assert.equal(seen?.signal.aborted, false);
		assert.deepEqual(outcome.result, {
			page: { title: "Page" },
			outline: '- heading "Page" [ref=a1]',
			items: ["other/x/y", "hello/default/i0"],
			note: "ok",
		});
		assert.deepEqual(outcome.items, ["other/x/y", "hello/default/i0"]);
		assert.equal(items.saved[0]?.plugin, "hello");
		assert.deepEqual(progress, ["r1 1 read"]);
		assert.deepEqual(logs, ["hello plugin: done"]);
		assert.deepEqual(tabs.calls, [
			"actor t1",
			"agent t1",
			"evaluate t1 document.title",
			"snapshot t1",
		]);
		assert.deepEqual(seen?.state.load(), { count: 1 });
	});

	it("saves items in the tab's profile", async () => {
		const { h, items } = host(
			plugin(async (context) => {
				await context.items.save({ kind: "files", title: "T", files: [{ path: "a", text: "" }] });
				return undefined;
			}),
			{ w1: "https://example.com/" },
		);
		const outcome = await h.runAction({
			tabId: "w1",
			plugin: "hello",
			action: "go",
			input: {},
			runId: "r2",
		});
		assert.equal(items.saved[0]?.profile, "work");
		assert.deepEqual(outcome.result, {});
		assert.equal(outcome.items.length, 1);
	});

	it("refuses a missing plugin or action, bad input, and the wrong page", async () => {
		const { h } = host(
			plugin(() => Promise.resolve({}), { matches: [{ hosts: ["example.com"] }] }),
			{
				t1: "https://example.com/",
				t2: "https://other.test/",
			},
		);
		const base = { tabId: "t1", plugin: "hello", action: "go", input: {}, runId: "r" };
		const cases: Array<[object, RegExp]> = [
			[{ plugin: "nope" }, /no page plugin nope is loaded/],
			[{ action: "stop" }, /hello has no action stop/],
			[{ action: "toString" }, /hello has no action toString/],
			[{ input: { n: "x" } }, /input: n: must be a number/],
			[{ input: { extra: 1 } }, /input: extra: not an input/],
			[{ tabId: "t2" }, /tab t2 is not on a page Hello runs on/],
		];
		for (const [change, error] of cases)
			await assert.rejects(
				h.runAction({ ...base, ...change }),
				(e: unknown) => e instanceof PluginActionError && error.test(e.message),
				String(error),
			);
		assert.deepEqual(h.checkRequest("hello", "go", { n: 2 }), { ok: true, input: { n: 2 } });
	});

	it("passes an action's own error through", async () => {
		const { h } = host(plugin(() => Promise.reject(new Error("the page changed"))));
		await assert.rejects(
			h.runAction({ tabId: "t1", plugin: "hello", action: "go", input: {}, runId: "r" }),
			/the page changed/,
		);
	});

	it("keeps results to plain JSON within the limit", () => {
		assert.deepEqual(cleanResult(undefined), {});
		assert.deepEqual(cleanResult({ a: 1, f() {}, d: new Date(0) }), {
			a: 1,
			d: "1970-01-01T00:00:00.000Z",
		});
		assert.throws(() => cleanResult("text"), /must return an object/);
		assert.throws(() => cleanResult([1]), /must return an object/);
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		assert.throws(() => cleanResult(cycle), /not JSON/);
		assert.throws(() => cleanResult({ big: "x".repeat(70_000) }), /over 65536 characters/);
	});

	it("stops page reads once the run's signal is aborted", async () => {
		const controller = new AbortController();
		const { h } = host(
			plugin(async (context) => {
				controller.abort();
				await context.page.evaluate("1");
				return {};
			}),
		);
		await assert.rejects(
			h.runAction({
				tabId: "t1",
				plugin: "hello",
				action: "go",
				input: {},
				runId: "r",
				signal: controller.signal,
			}),
			/the run was stopped/,
		);
	});
});

describe("plugin state", () => {
	it("is kept per plugin and profile, read once, written whole", () => {
		const dir = join(root.dir, "states");
		const states = pluginStates(dir, () => {});
		const a = states("hello", "default");
		assert.equal(a.load(), undefined);
		a.save({ n: 1 });
		assert.equal(states("hello", "default"), a);
		assert.deepEqual(JSON.parse(readFileSync(pluginStateFile(dir, "hello"), "utf8")), { n: 1 });
		const work = states("hello", "work");
		assert.equal(work.load(), undefined);
		assert.deepEqual(pluginStates(dir, () => {})("hello", "default").load(), { n: 1 });
		assert.equal(pluginStateFile(dir, "hello", "work"), join(dir, "work", "hello.json"));
	});
});

describe("the browser tab port", () => {
	function port() {
		const cdp = new FakePort();
		let worlds = 0;
		cdp.answer("Page.createIsolatedWorld", () => ({ executionContextId: ++worlds }));
		const tabs = {
			get(id: string) {
				return { id, url: "https://example.com/", title: "Example", profile: "default" };
			},
			handle(id: string) {
				return { id, targetId: "TARGET1" };
			},
		} as unknown as TabsForPlugins;
		const agent: Array<string> = [];
		const controls = {
			actorPort() {
				return { cdp, session: "S1", chooser: <T>(work: () => Promise<T>) => work() };
			},
			control() {
				return {
					snapshot: () => Promise.resolve({ snapshot: "- outline" }),
					asAgent<T>(work: () => Promise<T>) {
						agent.push("agent");
						return work();
					},
				};
			},
			downloads() {
				return [];
			},
		} as unknown as ControlsForPlugins;
		return { cdp, tabs: browserTabPort(tabs, controls), agent };
	}

	it("evaluates in one isolated world per document, made again when it is gone", async () => {
		const { cdp, tabs } = port();
		let fail = false;
		cdp.answer("Runtime.evaluate", (p) => {
			if (fail) {
				fail = false;
				throw new Error("Cannot find context with specified id");
			}
			return { result: { value: `context ${String(p.contextId)}` } };
		});
		assert.equal(await tabs.evaluate("t1", "1"), "context 1");
		assert.equal(await tabs.evaluate("t1", "2"), "context 1");
		fail = true;
		assert.equal(await tabs.evaluate("t1", "3"), "context 2");
		const worlds = cdp.sent("Page.createIsolatedWorld");
		assert.equal(worlds.length, 2);
		assert.deepEqual(worlds[0], { frameId: "TARGET1", worldName: "glasstab-plugin" });
		assert.equal(cdp.sent("Runtime.evaluate")[0]?.returnByValue, true);
	});

	it("rejects with what the page threw, without trying again", async () => {
		const { cdp, tabs } = port();
		cdp.answer("Runtime.evaluate", {
			exceptionDetails: { text: "Uncaught", exception: { description: "Error: nope" } },
		});
		await assert.rejects(tabs.evaluate("t1", "x"), /Error: nope/);
		assert.equal(cdp.sent("Runtime.evaluate").length, 1);
	});

	it("reads the tab, its outline, and works as the agent", async () => {
		const { tabs, agent } = port();
		assert.deepEqual(tabs.info("t1"), {
			url: "https://example.com/",
			title: "Example",
			profile: "default",
		});
		assert.equal(await tabs.snapshot("t1"), "- outline");
		assert.equal(await tabs.asAgent("t1", () => Promise.resolve(7)), 7);
		assert.deepEqual(agent, ["agent"]);
		assert.equal(typeof tabs.actor("t1", new AbortController().signal).click, "function");
	});
});
