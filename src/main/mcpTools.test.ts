import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { z } from "zod";
import { BrowserError, type TabSummary } from "../domain/browser.js";
import { COOKIE_REFUSAL, controlPolicy } from "../domain/browserAdvanced.js";
import type { Run } from "../domain/pageRuns.js";
import { tempDir } from "./fakes.test.js";
import { type BrowserExtras, browserTools, type ControlsPort } from "./mcpBrowser.js";
import { itemTools, type StagedPort, type StorePort } from "./mcpItems.js";
import { logTools } from "./mcpLogs.js";
import { type ProfileRow, profileTools } from "./mcpProfiles.js";
import { type PluginsPort, type RunsPort, runTools } from "./mcpRuns.js";
import { type TabsPort, tabTools } from "./mcpTabs.js";
import { callTool, contentOf, type Tool, tool, toolError, WithImage } from "./mcpTools.js";
import { PageControls } from "./pageControl.js";

const root = tempDir("mcp-tools");
after(root.done);

type Result = { content: Array<{ type: string; text?: string; data?: string }>; isError?: true };

function find(tools: ReadonlyArray<Tool>, name: string): Tool {
	const found = tools.find((t) => t.name === name);
	assert.ok(found, `no tool ${name}`);
	return found;
}

async function call(tools: ReadonlyArray<Tool>, name: string, args: unknown = {}): Promise<Result> {
	return (await callTool(find(tools, name), args)) as Result;
}

/** Parsed JSON, read field by field without casts. */
interface Json {
	readonly [key: string]: Json;
}

/** A field deep in parsed JSON, by a dotted path. */
function pick(value: unknown, path: string): unknown {
	let at = value;
	for (const key of path.split(".")) at = (at as Record<string, unknown> | undefined)?.[key];
	return at;
}

/** The JSON a call answered; fails on an error. */
async function ok(tools: ReadonlyArray<Tool>, name: string, args: unknown = {}): Promise<Json> {
	const result = await call(tools, name, args);
	assert.equal(result.isError, undefined, result.content[0]?.text);
	return JSON.parse(result.content[0]?.text ?? "null");
}

/** The error text a call answered; fails when it did not fail. */
async function refused(
	tools: ReadonlyArray<Tool>,
	name: string,
	args: unknown = {},
): Promise<string> {
	const result = await call(tools, name, args);
	assert.equal(result.isError, true, `${name} did not fail`);
	return result.content[0]?.text ?? "";
}

const extras: BrowserExtras = {
	devtools: async (id, operation) => ({ url: `devtools://${id}`, open: operation === "open" }),
	closePopup: () => {},
};

describe("tool and callTool", () => {
	const echo = tool("echo", "Says it back.", { n: z.number().int() }, async (a) => ({ n: a.n }));

	it("checks arguments against a strict object", async () => {
		assert.deepEqual(await echo.run({ n: 2 }), { n: 2 });
		await assert.rejects(async () => echo.run({ n: 2, extra: true }));
		await assert.rejects(async () => echo.run({ n: "2" }));
	});

	it("answers JSON text, an image beside it, and errors as isError text", async () => {
		assert.deepEqual(contentOf({ a: 1 }), [
			{ type: "text", text: JSON.stringify({ a: 1 }, null, 1) },
		]);
		const shown = contentOf(new WithImage({ w: 1 }, { data: "AAAA", mimeType: "image/png" }));
		assert.deepEqual(shown[1], { type: "image", data: "AAAA", mimeType: "image/png" });
		assert.equal(contentOf(new WithImage({}, null)).length, 1);
		const bad = (await callTool(echo, { n: "x" })) as Result;
		assert.equal(bad.isError, true);
		assert.match(bad.content[0]?.text ?? "", /^invalid: n: /);
	});

	it("puts a browser error's code in front", () => {
		assert.equal(toolError(new BrowserError("refused", "no")), "refused: no");
		assert.equal(toolError(new Error("plain")), "plain");
		assert.equal(toolError("text"), "text");
	});
});

describe("browser tools", () => {
	it("passes the cookie refusal through as refused, for storage and CDP", async () => {
		const asked: Array<unknown> = [];
		const controls = {
			readStorage: async (_id: string, args: unknown) => {
				asked.push(args);
				throw new BrowserError("refused", COOKIE_REFUSAL);
			},
			writeStorage: async () => {
				throw new BrowserError("refused", COOKIE_REFUSAL);
			},
			cdp: async () => {
				throw new BrowserError("refused", COOKIE_REFUSAL);
			},
		} as unknown as ControlsPort;
		const tools = browserTools(tool, controls, extras);
		assert.match(
			await refused(tools, "read_browser_storage", { tabId: "t1", store: "cookies" }),
			/^refused: cookies are blocked.*--allow-cookies/,
		);
		assert.deepEqual(asked, [{ store: "cookies" }]);
		assert.match(
			await refused(tools, "write_browser_storage", {
				tabId: "t1",
				store: "cookies",
				operation: "set",
				cookie: { name: "a", value: "b" },
			}),
			/^refused: /,
		);
		assert.match(
			await refused(tools, "browser_cdp", { tabId: "t1", method: "Network.getCookies" }),
			/^refused: /,
		);
		assert.match(
			await refused(tools, "read_browser_storage", { tabId: "t1", store: "everything" }),
			/^invalid: /,
		);
	});

	it("says a browser error again through explain", async () => {
		const controls = {
			control: () => {
				throw new BrowserError("detached", "the profile is stopped");
			},
		} as unknown as ControlsPort;
		const tools = browserTools(tool, controls, {
			...extras,
			explain: (id) => new BrowserError("detached", `tab ${id}: start_profile first`),
		});
		assert.equal(
			await refused(tools, "get_browser_state", { tabId: "t9" }),
			"detached: tab t9: start_profile first",
		);
	});

	it("refuses host paths by default, and stages files without a tab", async () => {
		const controls = new PageControls({
			state: join(root.dir, "uploads"),
			mac: false,
			log: () => {},
		});
		const tools = browserTools(tool, controls, extras);
		const file = join(root.dir, "local.txt");
		writeFileSync(file, "hello");
		assert.match(
			await refused(tools, "upload_browser_files", { tabId: "t1", selector: "#f", paths: [file] }),
			/^refused: uploading a file from this machine's disk is blocked/,
		);
		const staged = await ok(tools, "stage_browser_file", {
			name: "a.txt",
			data: Buffer.from("hello").toString("base64"),
		});
		assert.equal(staged.bytes, 5);
		assert.match(String(staged.fileId), /\S/);
		const more = await ok(tools, "stage_browser_file", {
			name: "a.txt",
			data: Buffer.from(" world").toString("base64"),
			fileId: staged.fileId,
			offset: 5,
		});
		assert.equal(more.bytes, 11);
		// Staged ids go on to the tab: with no tabs bound, the tab is not there, which is not a refusal.
		assert.match(
			await refused(tools, "upload_browser_files", {
				tabId: "t1",
				selector: "#f",
				fileIds: [staged.fileId],
			}),
			/^detached: /,
		);
		await controls.dispose();
	});

	it("allows host paths when the policy does", async () => {
		const controls = new PageControls({
			state: join(root.dir, "uploads-allowed"),
			policy: controlPolicy(["--allow-local-uploads"]),
			mac: false,
			log: () => {},
		});
		const tools = browserTools(tool, controls, extras);
		const file = join(root.dir, "local.txt");
		writeFileSync(file, "hello");
		assert.match(
			await refused(tools, "upload_browser_files", { tabId: "t1", selector: "#f", paths: [file] }),
			/^detached: /,
		);
		await controls.dispose();
	});

	it("drives recordings: start, status, list, read with a step image, delete", async () => {
		const asked: Array<{ id: string | undefined; args: Record<string, unknown> }> = [];
		const controls = {
			recording: async (id: string | undefined, args: Record<string, unknown>) => {
				asked.push({ id, args });
				if (args.command === "recording-read" && args.step !== undefined)
					return { step: args.step, data: "iVBORw0K", mimeType: "image/png" };
				return { ok: true };
			},
		} as unknown as ControlsPort;
		const tools = browserTools(tool, controls, extras);
		await ok(tools, "record_browser_actions", { tabId: "t1", operation: "start" });
		await ok(tools, "control_browser_recording", { tabId: "t1", operation: "status" });
		await ok(tools, "control_browser_recording", { tabId: "t1", operation: "stop", name: "flow" });
		await ok(tools, "list_browser_recordings", { limit: 5 });
		const read = (await call(tools, "read_browser_recording", {
			recordingId: "rec1",
			step: 2,
		})) as Result;
		assert.deepEqual(JSON.parse(read.content[0]?.text ?? ""), { step: 2, mimeType: "image/png" });
		assert.deepEqual(read.content[1], { type: "image", data: "iVBORw0K", mimeType: "image/png" });
		await ok(tools, "delete_browser_recording", { recordingId: "rec1" });
		assert.deepEqual(asked, [
			{ id: "t1", args: { command: "record", operation: "start" } },
			{ id: "t1", args: { command: "record-status" } },
			{ id: "t1", args: { command: "record", operation: "stop", name: "flow" } },
			{ id: undefined, args: { command: "recordings", limit: 5 } },
			{ id: undefined, args: { command: "recording-read", recordingId: "rec1", step: 2 } },
			{ id: undefined, args: { command: "record", operation: "delete", recordingId: "rec1" } },
		]);
	});

	it("rejects a tab id that is not one", async () => {
		const tools = browserTools(tool, {} as ControlsPort, extras);
		assert.match(await refused(tools, "get_browser_state", { tabId: "../x" }), /^invalid: tabId/);
	});

	it("opens DevTools through the extras", async () => {
		const tools = browserTools(tool, {} as ControlsPort, extras);
		assert.deepEqual(await ok(tools, "open_devtools", { tabId: "t1" }), {
			url: "devtools://t1",
			open: true,
		});
	});
});

describe("tab tools", () => {
	function port(): TabsPort & { closed: Array<string> } {
		const list: Array<TabSummary> = [
			{ id: "t1", url: "https://example.test/", title: "Example" } as unknown as TabSummary,
		];
		const closed: Array<string> = [];
		return {
			closed,
			list: () => list,
			hasProfile: (id) => id === "default" || id === "work",
			open: async (url) => {
				const tab = { id: "t2", url, title: "" } as unknown as TabSummary;
				list.push(tab);
				return tab;
			},
			close: (id) => {
				closed.push(id);
			},
			focus: async () => {},
			setWindowSize: async (size) =>
				({ ...size, applied: false }) as unknown as Awaited<ReturnType<TabsPort["setWindowSize"]>>,
			statusUrl: () => "http://127.0.0.1:4317/status",
		};
	}

	it("opens only http(s) and about:blank, in a known profile", async () => {
		const tools = tabTools(tool, port());
		assert.equal(pick(await ok(tools, "open_tab", { url: "about:blank" }), "tab.id"), "t2");
		assert.match(await refused(tools, "open_tab", { url: "file:///etc/hosts" }), /^invalid: /);
		assert.match(await refused(tools, "open_tab", { url: "javascript:alert(1)" }), /^invalid: /);
		assert.match(
			await refused(tools, "open_tab", { url: "about:blank", profile: "nope" }),
			/^profile-not-found: /,
		);
	});

	it("lists, closes, focuses, and links the status page", async () => {
		const p = port();
		const tools = tabTools(tool, p);
		assert.equal(pick(await ok(tools, "list_tabs"), "tabs.length"), 1);
		assert.deepEqual(await ok(tools, "close_tab", { tabId: "t1" }), { closed: true });
		assert.deepEqual(p.closed, ["t1"]);
		assert.equal(pick(await ok(tools, "focus_tab", { tabId: "t1" }), "tab.id"), "t1");
		assert.match(await refused(tools, "focus_tab", { tabId: "zz" }), /^tab-not-found: /);
		assert.deepEqual(await ok(tools, "status_link"), { url: "http://127.0.0.1:4317/status" });
		assert.match(
			await refused(tools, "set_window_size", { width: 10, height: 10 }),
			/^invalid: width/,
		);
	});
});

describe("profile tools", () => {
	function port(): { rows: Array<ProfileRow>; stopped: Array<string> } & Parameters<
		typeof profileTools
	>[1] {
		const rows: Array<ProfileRow> = [{ id: "default", builtIn: true, state: "running", tabs: 1 }];
		const stopped: Array<string> = [];
		return {
			rows,
			stopped,
			list: () => rows,
			create: (id, label) => {
				if (rows.some((r) => r.id === id)) throw new Error(`invalid: ${id} is taken`);
				rows.push({ id, ...(label ? { label } : {}), builtIn: false, state: "stopped", tabs: 0 });
			},
			start: async (id) => {
				const row = rows.find((r) => r.id === id);
				if (row) row.state = "running";
			},
			stop: async (id) => {
				stopped.push(id);
				const row = rows.find((r) => r.id === id);
				if (row) row.state = "stopped";
				return true;
			},
		};
	}

	it("creates, starts and stops a profile, and never stops default", async () => {
		const p = port();
		const tools = profileTools(tool, p);
		assert.equal(
			pick(await ok(tools, "create_profile", { id: "work", label: "Work" }), "profile.state"),
			"stopped",
		);
		assert.match(await refused(tools, "create_profile", { id: "work" }), /taken/);
		assert.match(await refused(tools, "create_profile", { id: "Bad Id" }), /^invalid: id/);
		assert.equal(
			pick(await ok(tools, "start_profile", { id: "work" }), "profile.state"),
			"running",
		);
		const stopped = await ok(tools, "stop_profile", { id: "work" });
		assert.deepEqual([stopped.closed, pick(stopped, "profile.state")], [true, "stopped"]);
		assert.match(await refused(tools, "stop_profile", { id: "default" }), /^refused: /);
		assert.match(await refused(tools, "start_profile", { id: "ghost" }), /^profile-not-found: /);
		assert.deepEqual(p.stopped, ["work"]);
		assert.equal(pick(await ok(tools, "list_profiles"), "profiles.length"), 2);
	});
});

describe("run tools", () => {
	const run: Run = {
		id: "rabc123",
		plugin: "hello-plugin",
		action: "collect_headings",
		input: {},
		status: "completed",
		profile: "default",
		tabId: "t1",
		openedTab: false,
		steps: [{ n: 1, label: "read", at: 1000 }] as Run["steps"],
		items: ["hello-plugin/headings/i1"],
		createdAt: 1000,
		startedAt: 1000,
		endedAt: 2000,
	};
	const started: Array<unknown> = [];
	const waits: Array<[string, number]> = [];
	const runs = {
		startRun: (request: unknown) => {
			started.push(request);
			return { ...run, status: "queued" };
		},
		waitForRun: async (id: string, ms: number) => {
			waits.push([id, ms]);
			if (id !== run.id) throw new Error(`run-not-found: no run ${id}`);
			return run;
		},
		listRuns: () => [],
		cancelRun: (id: string, reason: string) => ({ ...run, id, status: "cancelled", reason }),
	} as unknown as RunsPort;
	const plugins = {
		listPlugins: () => [{ id: "hello-plugin", name: "Hello" }],
		listActions: (url?: string) =>
			url?.startsWith("http://127.0.0.1") ? [{ plugin: "hello-plugin" }] : [],
		getDiagnostics: () => [],
	} as unknown as PluginsPort;
	const tools = runTools(tool, plugins, runs, (id) => {
		if (id !== "t1") throw new Error(`tab-not-found: no tab ${id}`);
		return "http://127.0.0.1:1/";
	});

	it("lists actions for a tab's page, or every one", async () => {
		assert.equal(pick(await ok(tools, "list_page_actions", { tabId: "t1" }), "actions.length"), 1);
		assert.equal(
			pick(
				await ok(tools, "list_page_actions", { url: "https://elsewhere.test/" }),
				"actions.length",
			),
			0,
		);
		assert.match(await refused(tools, "list_page_actions", { tabId: "t2" }), /^tab-not-found/);
		const all = await ok(tools, "list_page_actions");
		assert.deepEqual(all.plugins, [
			{ id: "hello-plugin", name: "Hello", version: null, home: null, pageCap: 1 },
		]);
	});

	it("starts, waits for and cancels a run, with ISO times", async () => {
		const queued = await ok(tools, "run_page_action", {
			plugin: "hello-plugin",
			action: "collect_headings",
			tabId: "t1",
		});
		assert.deepEqual(pick(queued, "run.status"), "queued");
		assert.deepEqual(started, [
			{ plugin: "hello-plugin", action: "collect_headings", input: {}, tabId: "t1" },
		]);
		const done = await ok(tools, "wait_page_run", { runId: run.id, timeoutMs: 500, tabId: "t1" });
		assert.equal(pick(done, "run.status"), "completed");
		assert.equal(pick(done, "run.endedAt"), new Date(2000).toISOString());
		assert.deepEqual(pick(done, "run.items"), ["hello-plugin/headings/i1"]);
		await ok(tools, "wait_page_run", { runId: run.id, waitSeconds: 2 });
		assert.deepEqual(waits.slice(0, 2), [
			[run.id, 500],
			[run.id, 2000],
		]);
		assert.match(await refused(tools, "wait_page_run", { runId: "rnope12" }), /^run-not-found/);
		assert.match(await refused(tools, "wait_page_run", { runId: "bad" }), /^invalid: runId/);
		const cancelled = await ok(tools, "cancel_page_run", { runId: run.id });
		assert.deepEqual(
			[pick(cancelled, "run.status"), pick(cancelled, "run.reason")],
			["cancelled", "cancelled"],
		);
	});
});

describe("item tools", () => {
	const kept: Array<{ collection: string; name: string; bytes: number; staged?: true }> = [];
	const taken: Array<string> = [];
	const released: Array<string> = [];
	const givenBack: Array<string> = [];
	let failKeep = false;
	const store = {
		dir: join(root.dir, "items"),
		listItems: () => [],
		readItem: () => null,
		keepImage: async (input: {
			collection: string;
			name: string;
			bytes: Uint8Array;
			staged?: true;
		}) => {
			if (failKeep) throw new Error("invalid: not a PNG, JPEG or WebP");
			kept.push({
				collection: input.collection,
				name: input.name,
				bytes: input.bytes.length,
				...(input.staged ? { staged: true as const } : {}),
			});
			return { id: `local/${input.collection}/${input.name}`, dir: "/x", files: [] };
		},
	} as unknown as StorePort;
	const staged: StagedPort = {
		take: async (fileId) => {
			taken.push(fileId);
			return new Uint8Array(8);
		},
		release: (fileId) => {
			released.push(fileId);
		},
		giveBack: (fileId) => {
			givenBack.push(fileId);
		},
	};
	const tools = itemTools(tool, store, staged);

	it("keeps an image from data or a staged file, exactly one", async () => {
		const fromData = await ok(tools, "keep_image", {
			collection: "refs",
			name: "a.png",
			data: Buffer.from("png!").toString("base64"),
		});
		assert.deepEqual(
			[fromData.id, fromData.size, fromData.replaced],
			["local/refs/a.png", 4, false],
		);
		await ok(tools, "keep_image", { collection: "refs", name: "b.png", fileId: "s1", tabId: "t1" });
		assert.deepEqual(taken, ["s1"]);
		assert.deepEqual(released, ["s1"]);
		assert.match(
			await refused(tools, "keep_image", { collection: "refs", name: "c.png" }),
			/exactly one/,
		);
		assert.match(
			await refused(tools, "keep_image", {
				collection: "refs",
				name: "c.png",
				data: "AA",
				fileId: "s1",
			}),
			/exactly one/,
		);
		assert.match(
			await refused(tools, "keep_image", { collection: "../up", name: "c.png", data: "AA==" }),
			/^invalid: collection/,
		);
		assert.deepEqual(
			kept.map((k) => k.name),
			["a.png", "b.png"],
		);
		assert.equal(kept[1]?.staged, true);
	});

	it("gives a staged file back when keeping it fails", async () => {
		failKeep = true;
		try {
			assert.match(
				await refused(tools, "keep_image", { collection: "refs", name: "d.png", fileId: "s2" }),
				/not a PNG/,
			);
			assert.deepEqual(givenBack, ["s2"]);
		} finally {
			failKeep = false;
		}
	});

	it("says when an item is not there, and checks its id", async () => {
		assert.match(await refused(tools, "read_item", { id: "hello-plugin/c/i1" }), /no item/);
		assert.match(await refused(tools, "read_item", { id: "../../etc" }), /^invalid: id/);
		assert.deepEqual(await ok(tools, "list_items"), { items: [] });
		assert.match(await refused(tools, "list_items", { since: "yesterday" }), /not a time/);
	});
});

describe("log tools", () => {
	const reads: Array<[string, string, number]> = [];
	const tools = logTools(tool, {
		read: (id, kind, limit) => {
			reads.push([id, kind, limit]);
			return [{ text: "hi" }];
		},
		tabs: () => [{ tabId: "t1", updatedAt: 1 }],
	});

	it("lists the logged tabs, and reads one tab's log", async () => {
		assert.deepEqual(await ok(tools, "read_tab_log"), { tabs: [{ tabId: "t1", updatedAt: 1 }] });
		assert.deepEqual(await ok(tools, "read_tab_log", { tabId: "t1", kind: "network", limit: 5 }), {
			tabId: "t1",
			kind: "network",
			entries: [{ text: "hi" }],
		});
		await ok(tools, "read_tab_log", { tabId: "t1" });
		assert.deepEqual(reads, [
			["t1", "network", 5],
			["t1", "console", 100],
		]);
		assert.match(
			await refused(tools, "read_tab_log", { tabId: "t1", kind: "dom" }),
			/^invalid: kind/,
		);
	});
});
