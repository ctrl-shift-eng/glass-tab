import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BrowserError, type TabSummary } from "../domain/browser.js";
import { type ControlPolicy, DEFAULT_POLICY } from "../domain/browserAdvanced.js";
import type { CdpParams } from "./cdp.js";
import { tempDir } from "./fakes.test.js";
import { chooserLock } from "./pageActor.js";
import {
	PageControl,
	PageControls,
	type PageHost,
	resolveUploadPath,
	StagedFiles,
	type TabsPort,
} from "./pageControl.js";
import { FakePort } from "./pageFakes.test.js";
import { RecordingStore } from "./pageRecorder.js";
import type { TabHandle } from "./tabs.js";

const SESSION = "S1";
const FRAME = "F1";

function isRefused(pattern: RegExp) {
	return function check(error: unknown): boolean {
		assert.ok(error instanceof BrowserError, String(error));
		assert.equal(error.code, "refused", error.message);
		assert.match(error.message, pattern);
		return true;
	};
}

function hasCode(code: string) {
	return function check(error: unknown): boolean {
		assert.ok(error instanceof BrowserError, String(error));
		assert.equal(error.code, code, error.message);
		return true;
	};
}

/** A page at `url` on a fake port, with the answers most calls need. */
function page(
	options: {
		policy?: Partial<ControlPolicy>;
		url?: string;
		dialog?: { type: string; message: string };
	} = {},
) {
	const port = new FakePort();
	port
		.answer("Page.getLayoutMetrics", {
			cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
			visualViewport: { clientWidth: 1600 },
		})
		.answer("Page.getNavigationHistory", { currentIndex: 0, entries: [{ id: 1 }] })
		.answer("Page.createIsolatedWorld", { executionContextId: 7 })
		.answer("Page.getFrameTree", {
			frameTree: { frame: { id: FRAME, url: "https://shop.example/" } },
		});
	const { dir, done } = tempDir("control");
	let dialog = options.dialog ?? null;
	const host: PageHost = {
		cdp: port,
		session: SESSION,
		frameId: FRAME,
		recordings: new RecordingStore(join(dir, "recordings")),
		brief: () => ({
			url: options.url ?? "https://shop.example/cart",
			title: "Cart",
			loading: false,
		}),
		dialog: () => dialog,
		popupsSince: () => [],
		mac: false,
		policy: { ...DEFAULT_POLICY, ...options.policy },
		chooser: chooserLock(),
	};
	const control = new PageControl(host, "t1abc");
	return {
		port,
		control,
		dir,
		done,
		setDialog(next: { type: string; message: string } | null) {
			dialog = next;
		},
	};
}

describe("PageControl: raw CDP", () => {
	it("refuses cookie commands by default, naming the opt-in", async () => {
		const { control, port, done } = page();
		try {
			for (const method of ["Network.getCookies", "Network.getAllCookies", "Storage.getCookies"])
				await assert.rejects(control.cdp(method), isRefused(/--allow-cookies/));
			await assert.rejects(
				control.cdp("Network.setCookie", { name: "a", value: "b" }),
				isRefused(/GLASSTAB_ALLOW_COOKIES=1/),
			);
			assert.equal(port.sent("Network.getCookies").length, 0, "nothing reached Chrome");
		} finally {
			done();
		}
	});

	it("runs cookie commands with --allow-cookies", async () => {
		const { control, port, done } = page({ policy: { allowCookies: true } });
		try {
			port.answer("Network.getCookies", { cookies: [{ name: "sid", value: "1" }] });
			const answer = await control.cdp("Network.getCookies", { urls: ["https://shop.example/"] });
			assert.deepEqual(answer.value, { cookies: [{ name: "sid", value: "1" }] });
			assert.equal(port.calls.at(-1)?.session, SESSION);
		} finally {
			done();
		}
	});

	it("refuses what would cut the control off or reach past the tab", async () => {
		const { control, done } = page({ policy: { allowCookies: true } });
		try {
			await assert.rejects(control.cdp("Network.disable"), hasCode("invalid"));
			await assert.rejects(control.cdp("Page.setInterceptFileChooserDialog"), hasCode("invalid"));
			await assert.rejects(control.cdp("Browser.close"), hasCode("invalid"));
			await assert.rejects(control.cdp("DOM.setFileInputFiles"), hasCode("invalid"));
		} finally {
			done();
		}
	});

	it("bounds an evaluation and reports a throw", async () => {
		const { control, port, done } = page();
		try {
			port.answer("Runtime.evaluate", (p: CdpParams) =>
				p.expression === "boom"
					? { exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom" } } }
					: { result: { value: 42 } },
			);
			assert.deepEqual(await control.evaluate("6 * 7"), { value: 42, truncated: false });
			assert.match(String((await control.evaluate("boom")).exception), /boom/);
			await assert.rejects(control.evaluate("  "), hasCode("invalid"));
		} finally {
			done();
		}
	});
});

describe("PageControl: storage", () => {
	it("runs the storage script in the page and answers the origin", async () => {
		const { control, port, done } = page();
		try {
			port.answer("Runtime.evaluate", { result: { value: { key: "k", value: "v" } } });
			const read = await control.readStorage({ store: "local", key: "k" });
			assert.deepEqual(read, {
				origin: "https://shop.example",
				store: "local",
				value: { key: "k", value: "v" },
				truncated: false,
			});
			const expression = String(port.sent("Runtime.evaluate")[0]?.expression);
			assert.ok(expression.includes('"store":"local"'));
			await control.writeStorage({ store: "session", operation: "clear" });
			assert.ok(
				String(port.sent("Runtime.evaluate")[1]?.expression).includes("const write = true"),
			);
		} finally {
			done();
		}
	});

	it("refuses the cookies store by default", async () => {
		const { control, port, done } = page();
		try {
			await assert.rejects(control.readStorage({ store: "cookies" }), isRefused(/--allow-cookies/));
			await assert.rejects(
				control.writeStorage({ store: "cookies", operation: "clear" }),
				isRefused(/--allow-cookies/),
			);
			assert.equal(port.calls.length > 0 ? port.sent("Network.getCookies").length : 0, 0);
		} finally {
			done();
		}
	});

	it("reads and writes cookies bound to the page when allowed", async () => {
		const { control, port, done } = page({ policy: { allowCookies: true } });
		try {
			port.answer("Network.getCookies", {
				cookies: [
					{ name: "sid", value: "1", domain: "shop.example", path: "/" },
					{ name: "pref", value: "dark", domain: "shop.example", path: "/" },
				],
			});
			port.answer("Network.setCookie", { success: true });
			const read = await control.readStorage({ store: "cookies", key: "pref" });
			assert.deepEqual(read.value, [
				{ name: "pref", value: "dark", domain: "shop.example", path: "/" },
			]);
			assert.deepEqual(port.sent("Network.getCookies")[0], { urls: ["https://shop.example/cart"] });
			await control.writeStorage({
				store: "cookies",
				operation: "set",
				cookie: { name: "new", value: "yes", httpOnly: true },
			});
			assert.deepEqual(port.sent("Network.setCookie")[0], {
				url: "https://shop.example/cart",
				name: "new",
				value: "yes",
				httpOnly: true,
			});
			await control.writeStorage({ store: "cookies", operation: "clear" });
			assert.deepEqual(
				port.sent("Network.deleteCookies").map((p) => p.name),
				["sid", "pref"],
			);
		} finally {
			done();
		}
	});

	it("needs an http(s) page", async () => {
		const { control, done } = page({ url: "about:blank" });
		try {
			await assert.rejects(control.readStorage({ store: "local" }), hasCode("invalid"));
		} finally {
			done();
		}
	});
});

/** An accessibility tree: a heading, a button, a text field and a password field. */
const AX_NODES = [
	{
		nodeId: "1",
		role: { value: "RootWebArea" },
		name: { value: "Cart" },
		childIds: ["2", "3", "4", "5"],
	},
	{
		nodeId: "2",
		parentId: "1",
		role: { value: "heading" },
		name: { value: "Your cart" },
		backendDOMNodeId: 11,
	},
	{
		nodeId: "3",
		parentId: "1",
		role: { value: "button" },
		name: { value: "Buy" },
		backendDOMNodeId: 12,
	},
	{
		nodeId: "4",
		parentId: "1",
		role: { value: "textbox" },
		name: { value: "Coupon" },
		value: { value: "SAVE10" },
		backendDOMNodeId: 13,
	},
	{
		nodeId: "5",
		parentId: "1",
		role: { value: "textbox" },
		name: { value: "Secret" },
		value: { value: "typed-value-9" },
		backendDOMNodeId: 14,
	},
];

function refOf(snapshot: string, name: string): string {
	const ref = new RegExp(`"${name}"[^\\n]*\\[ref=([^\\]]+)\\]`).exec(snapshot)?.[1];
	assert.ok(ref, `no ref for ${name} in ${snapshot}`);
	return ref;
}

describe("PageControl: snapshots and actions", () => {
	function snapshotPage() {
		const p = page();
		p.port
			.answer("Accessibility.getFullAXTree", { nodes: AX_NODES })
			.answer("DOM.describeNode", (params: CdpParams) => ({
				node: {
					backendNodeId: params.backendNodeId,
					nodeName: "INPUT",
					attributes: params.backendNodeId === 14 ? ["type", "password"] : ["type", "text"],
				},
			}))
			.answer("Runtime.evaluate", { result: { value: "visible" } })
			.answer("DOM.resolveNode", (params: CdpParams) => ({
				object: { objectId: `obj-${params.backendNodeId}` },
			}))
			.answer("DOM.getContentQuads", { quads: [[10, 20, 30, 20, 30, 40, 10, 40]] })
			.answer("Runtime.callFunctionOn", { result: { value: null } });
		return p;
	}

	it("outlines the page with refs and hides a password's value", async () => {
		const { control, done } = snapshotPage();
		try {
			const result = await control.snapshot();
			assert.match(result.snapshot, /heading "Your cart" \[ref=t1abc\.1\.\d+\]/);
			assert.match(result.snapshot, /textbox "Coupon" value="SAVE10"/);
			assert.match(result.snapshot, /textbox "Secret" value=\[redacted\]/);
			assert.ok(!result.snapshot.includes("typed-value-9"));
			assert.equal(result.state.viewport.deviceScaleFactor, 2);
			assert.equal(result.state.visible, true);
		} finally {
			done();
		}
	});

	it("clicks a ref at its middle, and a navigation makes its refs stale", async () => {
		const { control, port, done } = snapshotPage();
		try {
			const { snapshot } = await control.snapshot();
			const buy = refOf(snapshot, "Buy");
			const result = await control.action({ action: "click", ref: buy });
			assert.equal(result.outcome, "done");
			const mouse = port.sent("Input.dispatchMouseEvent");
			assert.deepEqual(
				mouse.map((m) => [m.type, m.x, m.y]),
				[
					["mouseMoved", 20, 30],
					["mousePressed", 20, 30],
					["mouseReleased", 20, 30],
				],
			);
			port.emit(
				"Page.frameNavigated",
				{ frame: { id: FRAME, url: "https://shop.example/next" } },
				SESSION,
			);
			await assert.rejects(control.action({ action: "click", ref: buy }), hasCode("stale-ref"));
			await assert.rejects(
				control.action({ action: "click", ref: "other1.1.1" }),
				hasCode("stale-ref"),
			);
		} finally {
			done();
		}
	});

	it("presses keys and types text as key events", async () => {
		const { control, port, done } = snapshotPage();
		try {
			await control.action({ action: "press", key: "Control+A" });
			const keys = port.sent("Input.dispatchKeyEvent");
			assert.deepEqual(
				keys.map((k) => [k.type, k.key]),
				[
					["rawKeyDown", "Control"],
					["rawKeyDown", "A"],
					["keyUp", "A"],
					["keyUp", "Control"],
				],
			);
			await control.action({ action: "type", text: "hi\n" });
			assert.ok(port.sent("Input.insertText").some((p) => p.text === "\n"));
			await assert.rejects(control.action({ action: "press", key: "Hyper+Q" }), hasCode("invalid"));
		} finally {
			done();
		}
	});

	it("refuses to act while a dialog is open", async () => {
		const { control, done, setDialog } = snapshotPage();
		try {
			setDialog({ type: "alert", message: "Wait" });
			await assert.rejects(control.action({ action: "press", key: "Enter" }), hasCode("busy"));
			await assert.rejects(control.snapshot(), hasCode("busy"));
		} finally {
			done();
		}
	});

	it("fills a file input a selector names", async () => {
		const { control, port, done } = page();
		try {
			port
				.answer("DOM.getDocument", { root: { nodeId: 1 } })
				.answer("DOM.querySelectorAll", { nodeIds: [5] })
				.answer("DOM.describeNode", {
					node: { backendNodeId: 55, nodeName: "INPUT", attributes: ["type", "file"] },
				});
			const result = await control.upload({ selector: "#up" }, ["/staged/a.txt"]);
			assert.deepEqual(result, { uploaded: 1, warnings: [] });
			assert.deepEqual(port.sent("DOM.setFileInputFiles")[0], {
				files: ["/staged/a.txt"],
				backendNodeId: 55,
			});
			port.answer("DOM.querySelectorAll", { nodeIds: [5, 6] });
			await assert.rejects(control.upload({ selector: "input" }, ["/x"]), /pass nth/);
			port.answer("DOM.querySelectorAll", { nodeIds: [] });
			await assert.rejects(control.upload({ selector: "#none" }, ["/x"]), hasCode("no-element"));
		} finally {
			done();
		}
	});

	it("stops listening when it is let go of", async () => {
		const { control, port, done } = page();
		try {
			assert.equal(port.listening, 1);
			await control.release();
			assert.equal(port.listening, 0);
		} finally {
			done();
		}
	});
});

describe("upload paths", () => {
	function tree() {
		const t = tempDir("upload");
		const allowed = join(t.dir, "allowed");
		mkdirSync(join(allowed, "nested"), { recursive: true });
		writeFileSync(join(allowed, "inside.txt"), "in");
		writeFileSync(join(allowed, "nested", "deep.txt"), "deep");
		writeFileSync(join(t.dir, "outside.txt"), "out");
		symlinkSync(join(t.dir, "outside.txt"), join(allowed, "escape.txt"));
		symlinkSync(join(allowed, "inside.txt"), join(allowed, "alias.txt"));
		symlinkSync(allowed, join(t.dir, "link-to-allowed"));
		return { ...t, allowed };
	}

	it("refuses every host path by default, naming both opt-ins", async () => {
		const t = tree();
		try {
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "inside.txt"), DEFAULT_POLICY),
				isRefused(/--allow-local-uploads.*--upload-dir/s),
			);
		} finally {
			t.done();
		}
	});

	it("takes any regular file with --allow-local-uploads", async () => {
		const t = tree();
		const policy = { allowLocalUploads: true, uploadDirs: [] };
		try {
			const real = await resolveUploadPath(join(t.dir, "outside.txt"), policy);
			assert.equal(readFileSync(real, "utf8"), "out");
			await assert.rejects(resolveUploadPath(t.allowed, policy), /not a regular file/);
			await assert.rejects(resolveUploadPath(join(t.dir, "missing.txt"), policy), /does not exist/);
			await assert.rejects(resolveUploadPath("relative.txt", policy), /absolute/);
		} finally {
			t.done();
		}
	});

	it("takes only regular files strictly inside an --upload-dir", async () => {
		const t = tree();
		const policy = { allowLocalUploads: false, uploadDirs: [t.allowed] };
		try {
			const inside = await resolveUploadPath(join(t.allowed, "inside.txt"), policy);
			assert.equal(readFileSync(inside, "utf8"), "in");
			const deep = await resolveUploadPath(join(t.allowed, "nested", "deep.txt"), policy);
			assert.equal(readFileSync(deep, "utf8"), "deep");
			// A link that stays inside is followed.
			assert.equal(await resolveUploadPath(join(t.allowed, "alias.txt"), policy), inside);
			// `..`, a link that leads out, and the directory itself are refused.
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "..", "outside.txt"), policy),
				isRefused(/--upload-dir/),
			);
			await assert.rejects(
				resolveUploadPath(`${t.allowed}/nested/../../outside.txt`, policy),
				isRefused(/--upload-dir/),
			);
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "escape.txt"), policy),
				isRefused(/--upload-dir/),
			);
			await assert.rejects(
				resolveUploadPath(join(t.dir, "outside.txt"), policy),
				isRefused(/--upload-dir/),
			);
			await assert.rejects(resolveUploadPath(t.allowed, policy), isRefused(/--upload-dir/));
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "nested"), policy),
				/not a regular file/,
			);
		} finally {
			t.done();
		}
	});

	it("says nothing of host paths outside an --upload-dir", async () => {
		const t = tree();
		const policy = { allowLocalUploads: false, uploadDirs: [t.allowed] };
		try {
			// A missing path outside: refused, not "does not exist".
			await assert.rejects(
				resolveUploadPath(join(t.dir, "missing.txt"), policy),
				isRefused(/--upload-dir/),
			);
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "..", "missing", "deeper.txt"), policy),
				isRefused(/--upload-dir/),
			);
			// A directory outside: refused, not "not a regular file".
			await assert.rejects(resolveUploadPath(t.dir, policy), isRefused(/--upload-dir/));
			// Inside, a missing file is still named missing, and a regular file is taken.
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "missing.txt"), policy),
				(error: unknown) => {
					assert.ok(error instanceof BrowserError);
					assert.equal(error.code, "invalid");
					assert.match(error.message, /does not exist/);
					return true;
				},
			);
			const inside = await resolveUploadPath(join(t.allowed, "inside.txt"), policy);
			assert.equal(readFileSync(inside, "utf8"), "in");
		} finally {
			t.done();
		}
	});

	it("follows the links of the upload directory itself", async () => {
		const t = tree();
		try {
			const policy = { allowLocalUploads: false, uploadDirs: [join(t.dir, "link-to-allowed")] };
			const real = await resolveUploadPath(join(t.allowed, "inside.txt"), policy);
			assert.equal(readFileSync(real, "utf8"), "in");
			const missing = { allowLocalUploads: false, uploadDirs: [join(t.dir, "gone")] };
			await assert.rejects(
				resolveUploadPath(join(t.allowed, "inside.txt"), missing),
				isRefused(/--upload-dir/),
			);
			await assert.rejects(
				resolveUploadPath(join(t.dir, "link-to-allowed", "missing.txt"), policy),
				/does not exist/,
			);
		} finally {
			t.done();
		}
	});
});

describe("StagedFiles", () => {
	it("stages a file in pieces, in order, under its own name", async () => {
		const t = tempDir("staged");
		try {
			const staging = new StagedFiles(join(t.dir, "staged"));
			const first = await staging.stage({
				name: "a.bin",
				data: Buffer.from("abc").toString("base64"),
			});
			const second = await staging.stage({
				name: "a.bin",
				data: Buffer.from("def").toString("base64"),
				fileId: first.fileId,
				offset: 3,
			});
			assert.equal(second.bytes, 6);
			await assert.rejects(
				staging.stage({ name: "a.bin", data: "AAAA", fileId: first.fileId, offset: 2 }),
				/starts at 6/,
			);
			await assert.rejects(
				staging.stage({ name: "b.bin", data: "AAAA", fileId: first.fileId, offset: 6 }),
				/id and name/,
			);
			const [path] = await staging.paths([first.fileId]);
			assert.ok(path?.endsWith("/a.bin"));
			assert.ok(path?.startsWith(join(t.dir, "staged")));
			assert.equal(readFileSync(path as string, "utf8"), "abcdef");
			staging.forget([first.fileId]);
			await assert.rejects(staging.paths([first.fileId]), /stage_browser_file/);
		} finally {
			t.done();
		}
	});

	it("is emptied when it starts, and keeps a taken file till it is given back", async () => {
		const t = tempDir("staged");
		try {
			const dir = join(t.dir, "staged");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "stale.txt"), "old");
			const staging = new StagedFiles(dir);
			assert.equal(existsSync(join(dir, "stale.txt")), false);
			const inline = await staging.write("in.txt", Buffer.from("inline").toString("base64"));
			assert.equal(readFileSync(inline, "utf8"), "inline");
			const { fileId } = await staging.stage({
				name: "p.png",
				data: Buffer.from("png").toString("base64"),
			});
			await assert.rejects(staging.take(fileId, 2), /over 2/);
			assert.equal(Buffer.from(await staging.take(fileId, 10)).toString(), "png");
			assert.equal(staging.has(fileId), false);
			staging.giveBack(fileId);
			assert.equal(staging.has(fileId), true);
		} finally {
			t.done();
		}
	});
});

/** A tab registry with one tab on a fake port. */
function registry(policy: ControlPolicy = DEFAULT_POLICY) {
	const t = tempDir("controls");
	const port = new FakePort();
	port
		.answer("DOM.getDocument", { root: { nodeId: 1 } })
		.answer("DOM.querySelectorAll", { nodeIds: [5] })
		.answer("DOM.describeNode", {
			node: { backendNodeId: 55, nodeName: "INPUT", attributes: ["type", "file"] },
		});
	const listed = new Set(["t1"]);
	const summary: TabSummary = {
		id: "t1",
		profile: "default",
		url: "https://shop.example/",
		title: "Shop",
		loading: false,
		focused: true,
		attached: true,
	};
	const tabs: TabsPort = {
		get(id) {
			if (!listed.has(id)) throw new BrowserError("tab-not-found", `no tab ${id}`);
			return summary;
		},
		popups: () => [],
		frames: () => [{ id: "F1", url: "https://shop.example/" }],
		dialog: () => null,
		answerDialog: () => Promise.resolve(),
		consoleEntries: () => ({ entries: [], next: 0, dropped: 0, attached: true }),
		networkEntries: () => ({ entries: [], next: 0, dropped: 0, attached: true }),
		responseBody: () =>
			Promise.resolve({ text: '{"n":"0123456789"}', kind: "json", truncated: false, masked: 1 }),
		requestBody: () => Promise.resolve({ refused: "the request has no body" }),
		downloads: () => [],
		cancelDownload: () => Promise.resolve(),
		debuggingPort: () => 9222,
	};
	const controls = new PageControls({ state: t.dir, policy, mac: false, log: () => {} });
	controls.bind(tabs);
	const handle = {
		id: "t1",
		profile: "default",
		targetId: "F1",
		session: SESSION,
		cdp: port,
	} as unknown as TabHandle;
	controls.hooks().attached?.(handle);
	return { ...t, port, controls, handle, listed };
}

describe("PageControls", () => {
	it("makes a control when a tab attaches and lets it go when it detaches", async () => {
		const r = registry();
		try {
			assert.ok(r.controls.control("t1"));
			r.controls.hooks().detached?.(r.handle, "gone");
			assert.throws(() => r.controls.control("t1"), hasCode("detached"));
			r.controls.hooks().attached?.({ ...r.handle, session: "S2" });
			assert.ok(r.controls.control("t1").isAttached);
			assert.throws(() => r.controls.control("nope"), hasCode("tab-not-found"));
			r.listed.delete("t1");
			r.controls.hooks().released?.({ ...r.handle, session: "S2" });
			await r.controls.settled();
			assert.throws(() => r.controls.control("t1"), hasCode("tab-not-found"));
		} finally {
			await r.controls.dispose();
			r.done();
		}
	});

	it("uploads staged and inline files, and refuses host paths by default", async () => {
		const r = registry();
		try {
			const staged = await r.controls.stage({
				name: "a.txt",
				data: Buffer.from("A").toString("base64"),
			});
			const result = await r.controls.upload("t1", {
				selector: "#up",
				fileIds: [staged.fileId],
				files: [{ name: "b.txt", data: Buffer.from("B").toString("base64") }],
			});
			assert.equal(result.uploaded, 2);
			const files = r.port.sent("DOM.setFileInputFiles")[0]?.files as Array<string>;
			assert.deepEqual(
				files.map((f) => readFileSync(f, "utf8")),
				["A", "B"],
			);
			for (const f of files) assert.ok(f.startsWith(join(r.dir, "staged")), f);
			await assert.rejects(
				r.controls.upload("t1", { selector: "#up", fileIds: [staged.fileId] }),
				/stage_browser_file/,
				"a staged file is used once",
			);
			const host = join(r.dir, "host.txt");
			writeFileSync(host, "host");
			await assert.rejects(
				r.controls.upload("t1", { selector: "#up", paths: [host] }),
				isRefused(/--allow-local-uploads/),
			);
			assert.equal(r.port.sent("DOM.setFileInputFiles").length, 1);
		} finally {
			await r.controls.dispose();
			r.done();
		}
	});

	it("uploads a host path inside --upload-dir", async () => {
		const t = tempDir("updir");
		const r = registry({ allowCookies: false, allowLocalUploads: false, uploadDirs: [t.dir] });
		try {
			writeFileSync(join(t.dir, "doc.txt"), "doc");
			await r.controls.upload("t1", { selector: "#up", paths: [join(t.dir, "doc.txt")] });
			const files = r.port.sent("DOM.setFileInputFiles")[0]?.files as Array<string>;
			assert.equal(readFileSync(files[0] as string, "utf8"), "doc");
			await assert.rejects(
				r.controls.upload("t1", { selector: "#up", paths: [join(r.dir, "nope.txt")] }),
				/does not exist|upload directories/,
			);
		} finally {
			await r.controls.dispose();
			r.done();
			t.done();
		}
	});

	it("blocks cookies in storage and raw CDP unless the policy allows them", async () => {
		const blocked = registry();
		const allowed = registry({ ...DEFAULT_POLICY, allowCookies: true });
		try {
			await assert.rejects(
				blocked.controls.readStorage("t1", { store: "cookies" }),
				isRefused(/--allow-cookies/),
			);
			await assert.rejects(
				blocked.controls.cdp("t1", "Network.getAllCookies"),
				isRefused(/--allow-cookies/),
			);
			allowed.port.answer("Network.getCookies", { cookies: [] });
			assert.deepEqual((await allowed.controls.readStorage("t1", { store: "cookies" })).value, []);
		} finally {
			await blocked.controls.dispose();
			await allowed.controls.dispose();
			blocked.done();
			allowed.done();
		}
	});

	it("answers bodies in ranges, and refusals as unavailable", async () => {
		const r = registry();
		try {
			const body = await r.controls.responseBody("t1", "R1", { offset: 2, maxBytes: 3 });
			assert.deepEqual(body, {
				text: 'n":',
				kind: "json",
				offset: 2,
				next: 5,
				totalChars: 18,
				truncated: false,
				masked: 1,
			});
			assert.deepEqual(await r.controls.requestBody("t1", "R1"), {
				unavailable: "the request has no body",
			});
			assert.match(r.controls.devtools("t1").url, /127\.0\.0\.1:9222\/devtools\/inspector\.html/);
		} finally {
			await r.controls.dispose();
			r.done();
		}
	});

	it("lists and reads recordings with no tab, and needs a tab to record", async () => {
		const r = registry();
		try {
			const list = await r.controls.recording(undefined, { command: "recordings" });
			assert.deepEqual(list.recordings, []);
			await assert.rejects(
				r.controls.recording(undefined, { command: "record", operation: "start" }),
				/needs a tab/,
			);
			await assert.rejects(
				r.controls.recording(undefined, { command: "recording-read", recordingId: "rmissing1" }),
				/no recording/,
			);
		} finally {
			await r.controls.dispose();
			r.done();
		}
	});
});
