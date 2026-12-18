import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	actionProblem,
	asCallArgs,
	isActOp,
	isBrowserOp,
	isRef,
	makeRef,
	parseRef,
} from "./browserOps.js";

describe("refs", () => {
	it("round-trips a ref", () => {
		const ref = makeRef("tab1x9", 3, 17);
		assert.equal(ref, "tab1x9.3.17");
		assert.ok(isRef(ref));
		assert.deepEqual(parseRef(ref), { runtime: "tab1x9", doc: 3, n: 17 });
	});

	it("refuses what is not a ref", () => {
		for (const bad of ["", "tab.1", "TAB.1.2", "t.1.x", "t.1.2.3", 42])
			assert.equal(isRef(bad), false, String(bad));
		assert.equal(parseRef("nope"), null);
	});
});

describe("ops", () => {
	it("tells reads from acts", () => {
		assert.ok(isBrowserOp("snapshot"));
		assert.ok(isBrowserOp("action"));
		assert.equal(isBrowserOp("drop-tables"), false);
		assert.ok(isActOp("navigate"));
		assert.equal(isActOp("state"), false);
	});
});

describe("call arguments", () => {
	it("copies out what each op takes", () => {
		assert.deepEqual(asCallArgs("state", { junk: 1 }), {});
		assert.deepEqual(asCallArgs("snapshot", { maxLength: 5000, junk: 1 }), { maxLength: 5000 });
		assert.equal(asCallArgs("snapshot", { maxLength: 10 }), null);
		assert.deepEqual(asCallArgs("screenshot", { format: "png" }), { format: "png" });
		assert.equal(asCallArgs("screenshot", { format: "gif" }), null);
		assert.deepEqual(asCallArgs("console", { level: "error", limit: 5 }), {
			level: "error",
			limit: 5,
		});
		assert.equal(asCallArgs("console", { level: "loud" }), null);
		assert.deepEqual(asCallArgs("network", { failed: true, headers: true }), {
			failed: true,
			headers: true,
		});
		assert.equal(asCallArgs("state", null), null);
	});

	it("checks navigation", () => {
		assert.deepEqual(asCallArgs("navigate", { to: "url", url: "https://example.test/" }), {
			to: "url",
			url: "https://example.test/",
		});
		assert.equal(asCallArgs("navigate", { to: "url", url: "file:///etc/hosts" }), null);
		assert.equal(asCallArgs("navigate", { to: "url" }), null);
		assert.equal(asCallArgs("navigate", { to: "back", url: "https://example.test/" }), null);
		assert.deepEqual(asCallArgs("navigate", { to: "reload", waitFor: { load: true } }), {
			to: "reload",
			waitFor: { load: true },
		});
		assert.equal(asCallArgs("navigate", { to: "reload", waitFor: { timeoutMs: 5 } }), null);
	});

	it("checks actions", () => {
		assert.deepEqual(asCallArgs("action", { action: "click", ref: "t1.1.2" }), {
			action: "click",
			ref: "t1.1.2",
		});
		assert.deepEqual(asCallArgs("action", { action: "click", x: 10, y: 20 }), {
			action: "click",
			x: 10,
			y: 20,
		});
		assert.equal(asCallArgs("action", { action: "click" }), null);
		assert.equal(asCallArgs("action", { action: "click", x: 10 }), null);
		assert.equal(asCallArgs("action", { action: "fly", ref: "t1.1.2" }), null);
		assert.equal(asCallArgs("action", { action: "fill", ref: "t1.1.2" }), null);
		assert.deepEqual(asCallArgs("action", { action: "fill", ref: "t1.1.2", text: "" }), {
			action: "fill",
			ref: "t1.1.2",
			text: "",
		});
		assert.equal(asCallArgs("action", { action: "select", ref: "t1.1.2", values: [] }), null);
		assert.equal(asCallArgs("action", { action: "scroll" }), null);
		assert.deepEqual(asCallArgs("action", { action: "scroll", deltaY: 300 }), {
			action: "scroll",
			deltaY: 300,
		});
	});

	it("says why an action is not one", () => {
		assert.match(String(actionProblem({ action: "press" })), /key/);
		assert.match(String(actionProblem({ action: "click", ref: "a.1.1", x: 1, y: 1 })), /not both/);
		assert.match(String(actionProblem({ action: "drag", ref: "a.1.1", toX: 4 })), /toX and toY/);
		assert.equal(actionProblem({ action: "drag", ref: "a.1.1", toRef: "a.1.2" }), null);
		assert.equal(actionProblem({ action: "type", text: "hi" }), null);
	});
});
