import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	connectGlassTab,
	defaultToken,
	defaultUrl,
	describeLocator,
	GlassTabError,
	glassTabHome,
	matchOutline,
	outlineElements,
	rpcAnswer,
} from "./glasstab-browser.js";

const OUTLINE = `- heading "Create" [level=1] [ref=k3.2.1]
  - button "Upload images" [ref=k3.2.2]
  - textbox "Prompt" [focused] value="golden hour" [ref=k3.2.3]
  - button "Search" [ref=k3.2.4]
  - text "4 results"
  - button "Download \\"best\\"" [ref=k3.2.5]
  - button "Download all (4)" [ref=k3.2.6]
  - img [ref=k3.2.7]`;

/** The test's bearer value, made at run time. */
const BEARER = ["mock", "bearer", String(process.pid)].join("-");
const dir = mkdtempSync(join(tmpdir(), "glasstab-automation-"));

type Args = Record<string, unknown>;
type Handler = (args: Args) => unknown;

interface Mock {
	url: string;
	calls: Array<{ tool: string; args: Args }>;
	tools: Map<string, Handler>;
	stream: boolean;
	close(): Promise<void>;
}

/** A stand-in for the daemon's MCP endpoint: tools/call answered by the test's handlers. */
function mockServer(): Promise<Mock> {
	const calls: Array<{ tool: string; args: Args }> = [];
	const tools = new Map<string, Handler>();
	const mock = { calls, tools, stream: false } as Mock;
	function answer(res: ServerResponse, id: unknown, payload: object): void {
		const message = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
		if (mock.stream) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`event: message\ndata: ${message}\n\n`);
		} else {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(message);
		}
	}
	const server = createServer(function handle(req: IncomingMessage, res: ServerResponse) {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			if (req.headers.authorization !== `Bearer ${BEARER}`) {
				res.writeHead(401, { "www-authenticate": 'Bearer realm="glasstab"' });
				res.end();
				return;
			}
			const rpc = JSON.parse(body) as { id: unknown; params: { name: string; arguments: Args } };
			const { name, arguments: args } = rpc.params;
			calls.push({ tool: name, args });
			const handler = tools.get(name);
			if (!handler) {
				answer(res, rpc.id, { error: { code: -32602, message: `unknown tool ${name}` } });
				return;
			}
			try {
				const value = handler(args);
				const content =
					typeof value === "object" && value !== null && "image" in value
						? [{ type: "image", data: String(value.image), mimeType: "image/jpeg" }]
						: [{ type: "text", text: JSON.stringify(value) }];
				answer(res, rpc.id, { result: { content } });
			} catch (error) {
				answer(res, rpc.id, {
					result: { isError: true, content: [{ type: "text", text: (error as Error).message }] },
				});
			}
		});
	});
	return new Promise((done) => {
		server.listen(0, "127.0.0.1", () => {
			mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
			mock.close = () =>
				new Promise((closed) => {
					server.close(() => closed());
				});
			done(mock);
		});
	});
}

let mock: Mock;
before(async () => {
	mock = await mockServer();
});
after(async () => {
	await mock.close();
	rmSync(dir, { recursive: true, force: true });
});

function reset(): void {
	mock.calls.length = 0;
	mock.tools.clear();
	mock.stream = false;
	mock.tools.set("get_browser_state", () => ({
		state: { url: "https://example.com/", title: "Example", loading: false },
	}));
}

function connect() {
	return connectGlassTab({ tab: "abc123", url: mock.url, token: BEARER, log: null });
}

describe("reading outlines", () => {
	it("reads each element's role, name and ref", () => {
		const all = outlineElements(OUTLINE);
		assert.deepEqual(
			all.map((e) => e.ref),
			["k3.2.1", "k3.2.2", "k3.2.3", "k3.2.4", "k3.2.5", "k3.2.6", "k3.2.7"],
		);
		assert.deepEqual([all[4]?.role, all[4]?.name], ["button", 'Download "best"']);
		assert.deepEqual([all[6]?.role, all[6]?.name], ["img", ""]);
	});

	it("matches locators by role and name, exactly, loosely or by pattern", () => {
		const refs = (l: Parameters<typeof matchOutline>[1]) =>
			matchOutline(OUTLINE, l).map((e) => e.ref);
		assert.deepEqual(refs({ role: "button", name: "search" }), ["k3.2.4"]);
		assert.deepEqual(refs({ role: "button", name: "Download" }), []);
		assert.equal(refs({ role: "button", name: "download", exact: false }).length, 2);
		assert.deepEqual(refs({ name: /all \(\d+\)/ }), ["k3.2.6"]);
		assert.deepEqual(refs({ role: "img" }), ["k3.2.7"]);
		assert.deepEqual(refs({}), []);
		assert.match(
			matchOutline(OUTLINE, { role: "textbox", name: "Prompt" })[0]?.line ?? "",
			/value=/,
		);
	});

	it("describes locators in words", () => {
		assert.equal(describeLocator({ role: "button", name: "Go" }), 'button "Go"');
		assert.equal(describeLocator({ name: /x/ }), "element /x/");
		assert.equal(describeLocator({ ref: "a1" }), "a1");
		assert.equal(describeLocator({ label: "Email" }), 'field labelled "Email"');
		assert.equal(describeLocator({ testId: "go" }), '[data-testid="go"]');
		assert.equal(describeLocator({ text: "Hi" }), 'text "Hi"');
		assert.equal(describeLocator({ css: "#x" }), "#x");
	});
});

describe("finding the daemon", () => {
	it("reads the home folder, address and token from the environment first", async () => {
		const env = {
			GLASSTAB_HOME: dir,
			GLASSTAB_MCP_URL: "http://127.0.0.1:9/mcp",
			GLASSTAB_TOKEN: " t ",
		};
		assert.equal(glassTabHome(env), dir);
		assert.equal(await defaultUrl(env), "http://127.0.0.1:9/mcp");
		assert.equal(await defaultToken(env), "t");
	});

	it("reads the port from server.json and the token from the token file", async () => {
		const home = join(dir, "home");
		mkdirSync(home, { recursive: true });
		const env = { GLASSTAB_HOME: home };
		assert.equal(await defaultUrl(env), "");
		assert.equal(await defaultToken(env), "");
		writeFileSync(join(home, "server.json"), JSON.stringify({ pid: 1, port: 4321 }));
		writeFileSync(join(home, "token"), `${BEARER}\n`);
		assert.equal(await defaultUrl(env), "http://127.0.0.1:4321/mcp");
		assert.equal(await defaultToken(env), BEARER);
		writeFileSync(join(home, "server.json"), JSON.stringify({ port: 70000 }));
		assert.equal(await defaultUrl(env), "");
	});

	it("says what is missing when GlassTab is not running or there is no token", async () => {
		const empty = { GLASSTAB_HOME: join(dir, "nothing") };
		await assert.rejects(connectGlassTab({ tab: "abc123", env: empty }), /GlassTab is not running/);
		await assert.rejects(
			connectGlassTab({ tab: "abc123", url: "http://127.0.0.1:1/mcp", env: empty }),
			/no GlassTab token/,
		);
	});

	it("connects through server.json and the token file", async () => {
		reset();
		const home = join(dir, "live");
		mkdirSync(home, { recursive: true });
		writeFileSync(
			join(home, "server.json"),
			JSON.stringify({ pid: 1, port: Number(new URL(mock.url).port) }),
		);
		writeFileSync(join(home, "token"), BEARER);
		const browser = await connectGlassTab({
			tab: "abc123",
			env: { GLASSTAB_HOME: home },
			log: null,
		});
		assert.equal(browser.tab, "abc123");
		assert.deepEqual(mock.calls[0], { tool: "get_browser_state", args: { tabId: "abc123" } });
	});
});

describe("answers", () => {
	it("reads a JSON body or the first answer of an event stream", () => {
		assert.deepEqual(rpcAnswer("application/json", '{"result":{"content":[]}}'), {
			result: { content: [] },
		});
		const stream =
			'event: message\ndata: {"jsonrpc":"2.0","method":"note"}\n\nevent: message\ndata: {"id":1,"result":{"content":[]}}\n\n';
		assert.deepEqual(rpcAnswer("text/event-stream", stream), { id: 1, result: { content: [] } });
		assert.throws(() => rpcAnswer("text/event-stream", "event: ping\n\n"), /no answer/);
	});
});

describe("driving a tab", () => {
	it("refuses a wrong token, and says when the daemon does not answer", async () => {
		reset();
		await assert.rejects(
			connectGlassTab({ tab: "abc123", url: mock.url, token: `${BEARER}-wrong`, log: null }),
			/refused the token/,
		);
		await assert.rejects(
			connectGlassTab({ tab: "abc123", url: "http://127.0.0.1:1/mcp", token: BEARER, log: null }),
			(e: unknown) => e instanceof GlassTabError && /did not answer/.test(e.message),
		);
	});

	it("sends the tab's id on every call, finds by outline, and passes tool errors on", async () => {
		reset();
		mock.stream = true;
		mock.tools.set("read_browser_snapshot", () => ({ snapshot: OUTLINE }));
		mock.tools.set("browser_action", (a) => {
			if (a.ref === "k3.2.6") throw new Error("invalid: stale ref");
			return { warnings: a.action === "click" ? ["slow page"] : [] };
		});
		const lines: Array<string> = [];
		const browser = await connectGlassTab({
			tab: "abc123",
			url: mock.url,
			token: BEARER,
			log: (l) => lines.push(l),
		});
		await browser.click({ role: "button", name: "Search" });
		await browser.fill({ role: "textbox", name: "Prompt" }, "secret words");
		await browser.press("Enter");
		await assert.rejects(browser.click({ name: /all/ }), /browser_action: invalid: stale ref/);
		await assert.rejects(browser.call("no_such_tool"), /unknown tool no_such_tool/);
		const actions = mock.calls.filter((c) => c.tool === "browser_action").map((c) => c.args);
		assert.deepEqual(actions, [
			{ tabId: "abc123", action: "click", ref: "k3.2.4" },
			{ tabId: "abc123", action: "fill", ref: "k3.2.3", text: "secret words" },
			{ tabId: "abc123", action: "press", key: "Enter" },
			{ tabId: "abc123", action: "click", ref: "k3.2.6" },
		]);
		assert.ok(mock.calls.every((c) => c.args.tabId === "abc123"));
		assert.deepEqual(lines, [
			'  1  click button "Search"  (slow page)',
			'  2  fill textbox "Prompt" (12 characters)',
			"  3  press Enter",
		]);
		assert.ok(!lines.join("\n").includes("secret words"));
	});

	it("finds a point in the page by label, then clicks it before typing", async () => {
		reset();
		mock.tools.set("evaluate_browser", (a) => {
			assert.match(String(a.expression), /"label":"Email"/);
			return { value: { x: 10.5, y: -3 } };
		});
		mock.tools.set("browser_action", () => ({}));
		const browser = await connect();
		await browser.type("hi", { label: "Email" });
		const actions = mock.calls.filter((c) => c.tool === "browser_action").map((c) => c.args);
		assert.deepEqual(actions, [
			{ tabId: "abc123", action: "click", x: 10.5, y: 0 },
			{ tabId: "abc123", action: "type", text: "hi" },
		]);
	});

	it("gives up finding an element with what the page showed", async () => {
		reset();
		mock.tools.set("read_browser_snapshot", () => ({ snapshot: OUTLINE }));
		const browser = await connect();
		await assert.rejects(
			browser.find({ role: "button", name: "Missing" }, 0),
			/could not find button "Missing" within 0s\.\nThe page now:\n- heading "Create"/,
		);
	});

	it("waits for text, an address and a response", async () => {
		reset();
		let looks = 0;
		mock.tools.set("evaluate_browser", () => {
			looks++;
			return {
				value: { text: looks > 1 ? "Results ready" : "Loading", url: "https://example.com/r" },
			};
		});
		mock.tools.set("read_browser_network", () => ({
			entries:
				looks > 1
					? [
							{ id: "1", url: "https://example.com/old", finished: true },
							{ id: "2", url: "https://example.com/api/search", status: 200, finished: true },
						]
					: [{ id: "1", url: "https://example.com/old", finished: true }],
		}));
		const browser = await connect();
		await browser.waitFor({
			text: "Results",
			url: "/r",
			response: "/api/search",
			status: 200,
			timeoutMs: 5000,
		});
		assert.ok(looks >= 2);
		await assert.rejects(
			browser.waitFor({ textGone: "Results", timeoutMs: 0 }),
			/waited 0s for text "Results" to go/,
		);
	});

	it("stages files to upload in pieces, and saves a download in pieces", async () => {
		reset();
		const file = join(dir, "upload.txt");
		writeFileSync(file, "upload bytes");
		mock.tools.set("stage_browser_file", (a) => {
			assert.equal(Buffer.from(String(a.data), "base64").toString(), "upload bytes");
			return { fileId: "f1" };
		});
		mock.tools.set("upload_browser_files", () => ({ warnings: [] }));
		let listed = 0;
		mock.tools.set("list_browser_downloads", () => {
			listed++;
			return {
				downloads: listed > 1 ? [{ id: "d1", name: "report.txt", state: "done" }] : [],
			};
		});
		mock.tools.set("browser_action", () => ({}));
		mock.tools.set("read_browser_file", (a) =>
			a.offset === 0
				? { data: Buffer.from("first ").toString("base64"), next: 6 }
				: { data: Buffer.from("second").toString("base64"), next: null },
		);
		const browser = await connect();
		await browser.upload({ css: "input[type=file]", nth: 1 }, [file]);
		const upload = mock.calls.find((c) => c.tool === "upload_browser_files")?.args;
		assert.deepEqual(upload, {
			tabId: "abc123",
			selector: "input[type=file]",
			nth: 1,
			fileIds: ["f1"],
		});
		const saved = join(dir, "report.txt");
		await browser.download({ ref: "k1" }, saved, 5000);
		assert.equal(readFileSync(saved, "utf8"), "first second");
		const reads = mock.calls
			.filter((c) => c.tool === "read_browser_file")
			.map((c) => c.args.offset);
		assert.deepEqual(reads, [0, 6]);
	});

	it("runs a page plugin's action and waits for its run", async () => {
		reset();
		mock.tools.set("run_page_action", (a) => {
			assert.deepEqual(a, {
				tabId: "abc123",
				plugin: "hello-plugin",
				action: "collect_headings",
				input: {},
			});
			return { run: { id: "rrun0001", status: "queued" } };
		});
		let waits = 0;
		mock.tools.set("wait_page_run", (a) => {
			waits++;
			assert.equal(a.runId, "rrun0001");
			return {
				run: { id: "rrun0001", status: waits > 1 ? "completed" : "running", items: ["a/b/c"] },
			};
		});
		const browser = await connect();
		const run = await browser.runAction("hello-plugin", "collect_headings");
		assert.equal(run.status, "completed");
		assert.equal(waits, 2);
		mock.tools.set("wait_page_run", () => ({ run: { status: "failed", reason: "no tab" } }));
		await assert.rejects(browser.runAction("hello-plugin", "collect_headings"), /failed: no tab/);
	});

	it("evaluates, and saves a screenshot", async () => {
		reset();
		mock.tools.set("evaluate_browser", (a) =>
			a.expression === "boom" ? { exception: "Error: boom" } : { value: 42 },
		);
		mock.tools.set("capture_browser_screenshot", () => ({
			image: Buffer.from("jpeg").toString("base64"),
		}));
		const browser = await connect();
		assert.equal(await browser.evaluate<number>("6 * 7"), 42);
		await assert.rejects(browser.evaluate("boom"), /the page threw/);
		const shot = join(dir, "shot.jpg");
		await browser.screenshot(shot);
		assert.equal(readFileSync(shot, "utf8"), "jpeg");
	});
});
