import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GAVE_UP, PRESS_BLOCKED } from "../domain/locator.js";
import type { CdpParams } from "./cdp.js";
import { CdpActor, chooserLock } from "./pageActor.js";
import { FakePort } from "./pageFakes.test.js";

const SESSION = "S1";

/** A page with `#go` (a button, node 42) and `#file` (a file input, node 43); nothing else is found. */
function actor(signal?: AbortSignal) {
	const port = new FakePort();
	const nodes: Record<string, number> = { "#go": 42, "#file": 43, "#pick": 44 };
	port
		.answer("Runtime.evaluate", (p: CdpParams) => {
			const css = /querySelector\("([^"]+)"\)/.exec(String(p.expression))?.[1] ?? "";
			const id = nodes[css];
			return id ? { result: { objectId: `obj-${id}` } } : { result: { subtype: "null" } };
		})
		.answer("DOM.describeNode", (p: CdpParams) => {
			if (typeof p.objectId === "string")
				return { node: { backendNodeId: Number(p.objectId.slice(4)) } };
			return p.backendNodeId === 43
				? { node: { nodeName: "INPUT", attributes: ["type", "file"] } }
				: { node: { nodeName: "BUTTON", attributes: [] } };
		})
		.answer("DOM.getBoxModel", { model: { content: [10, 20, 50, 20, 50, 60, 10, 60] } })
		.answer("DOM.resolveNode", (p: CdpParams) => ({
			object: { objectId: `obj-${p.backendNodeId}` },
		}))
		.answer("Page.getFrameTree", { frameTree: { frame: { id: "F1", loaderId: "L1" } } })
		.answer("DOM.getNodeForLocation", { backendNodeId: 42, frameId: "F1" })
		.answer("Input.dispatchMouseEvent", (p: CdpParams) => {
			// Pressing `#pick` opens the page's file chooser, for node 45.
			if (p.type === "mousePressed" && port.sent("Page.setInterceptFileChooserDialog").length)
				port.emit("Page.fileChooserOpened", { backendNodeId: 45 }, SESSION);
			return {};
		});
	const a = new CdpActor(
		{
			cdp: port,
			session: SESSION,
			download: (start) =>
				start().then(() => ({ path: "/downloads/a.txt", name: "a.txt", bytes: 1 })),
			chooser: chooserLock(),
		},
		signal,
	);
	return { port, a };
}

function mouse(port: FakePort): Array<[unknown, unknown, unknown]> {
	return port.sent("Input.dispatchMouseEvent").map((m) => [m.type, m.x, m.y]);
}

describe("CdpActor", () => {
	it("finds by CSS and clicks the middle of the element", async () => {
		const { port, a } = actor();
		await a.click({ css: "#go" });
		assert.deepEqual(mouse(port), [
			["mouseMoved", 30, 40],
			["mousePressed", 30, 40],
			["mouseReleased", 30, 40],
		]);
		assert.ok(port.calls.every((c) => c.session === SESSION));
		// The later target of a list is tried when the first finds nothing.
		await a.click([{ css: "#none" }, { css: "#go" }]);
		assert.equal(mouse(port).length, 6);
	});

	it("fills by focusing the element and inserting the text", async () => {
		const { port, a } = actor();
		await a.fill({ css: "#go" }, "hello");
		assert.match(
			String(port.sent("Runtime.callFunctionOn")[0]?.functionDeclaration),
			/this\.focus\(\)/,
		);
		assert.deepEqual(port.sent("Input.insertText"), [{ text: "hello" }]);
		await a.fill({ css: "#go" }, "");
		assert.equal(port.sent("Input.dispatchKeyEvent")[0]?.key, "Delete");
	});

	it("gives a file input its files, and answers the chooser another element opens", async () => {
		const { port, a } = actor();
		await a.upload({ css: "#file" }, ["/staged/a.txt"]);
		assert.deepEqual(port.sent("DOM.setFileInputFiles")[0], {
			files: ["/staged/a.txt"],
			backendNodeId: 43,
		});
		await a.upload({ css: "#pick" }, ["/staged/b.txt"], 2000);
		assert.deepEqual(port.sent("DOM.setFileInputFiles")[1], {
			files: ["/staged/b.txt"],
			backendNodeId: 45,
		});
		assert.deepEqual(
			port.sent("Page.setInterceptFileChooserDialog").map((p) => p.enabled),
			[true, false],
		);
		assert.equal(port.listening, 0, "it stops listening once the upload is done");
	});

	it("gives up looking after its timeout, naming what it looked for", async () => {
		const { a } = actor();
		await assert.rejects(a.waitFor({ css: "#none" }, 50), /#none was not found within 0 s/);
	});

	it("begins no press once the run's signal is aborted", async () => {
		const controller = new AbortController();
		const { port, a } = actor(controller.signal);
		controller.abort();
		await assert.rejects(a.click({ css: "#go" }), (error: Error) =>
			error.message.includes(GAVE_UP),
		);
		assert.equal(port.sent("Input.dispatchMouseEvent").length, 0);
	});

	it("presses a bound click only on the document it was armed on", async () => {
		const { port, a } = actor();
		assert.equal(await a.documentId(), "F1/L1");
		await a.click({ css: "#go" }, undefined, { document: "F1/L1" });
		assert.equal(
			port.sent("Input.dispatchMouseEvent").filter((m) => m.type === "mousePressed").length,
			1,
		);
		await assert.rejects(
			a.click({ css: "#go" }, undefined, { document: "F1/L0" }),
			new RegExp(PRESS_BLOCKED),
		);
		port.answer("DOM.getNodeForLocation", { backendNodeId: 99, frameId: "F2" });
		await assert.rejects(
			a.click({ css: "#go" }, undefined, { document: "F1/L1" }),
			/another frame/,
		);
		assert.equal(
			port.sent("Input.dispatchMouseEvent").filter((m) => m.type === "mousePressed").length,
			1,
		);
	});

	it("downloads what a click starts", async () => {
		const { port, a } = actor();
		const got = await a.download({ css: "#go" });
		assert.equal(got.name, "a.txt");
		assert.equal(mouse(port).length, 3);
	});
});
