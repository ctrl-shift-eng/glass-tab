import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BrowserError,
	clip,
	consoleLevel,
	dialogType,
	inspectorUrl,
	isBrowserErrorCode,
	isInspectorPage,
	isOpenableUrl,
	isPathInside,
	isTabId,
	isTargetId,
	isTargetInfo,
	isWebUrl,
	mimeTypeOf,
	restoredUrl,
	safeFileName,
	tabIdFrom,
} from "./browser.js";

describe("browser ids", () => {
	it("accepts tab ids of 1 to 16 lowercase letters and digits", () => {
		assert.ok(isTabId("a"));
		assert.ok(isTabId("abc123"));
		assert.ok(isTabId("a".repeat(16)));
		assert.ok(!isTabId(""));
		assert.ok(!isTabId("a".repeat(17)));
		assert.ok(!isTabId("ABC"));
		assert.ok(!isTabId("a-b"));
		assert.ok(!isTabId(42));
	});

	it("accepts CDP target ids", () => {
		assert.ok(isTargetId("8F2D0C6B5A4E3D2C1B0A"));
		assert.ok(isTargetId("abc-def"));
		assert.ok(!isTargetId("a/b"));
		assert.ok(!isTargetId(""));
	});

	it("makes a tab id from random bytes", () => {
		const id = tabIdFrom(new Uint8Array([0, 1, 25, 26, 35, 36]));
		assert.equal(id, "abz09a");
		assert.ok(isTabId(id));
	});
});

describe("browser errors", () => {
	it("carries a stable code", () => {
		const error = new BrowserError("detached", "Chrome is not running");
		assert.equal(error.code, "detached");
		assert.equal(error.message, "Chrome is not running");
		assert.ok(error instanceof Error);
		assert.ok(isBrowserErrorCode("tab-not-found"));
		assert.ok(!isBrowserErrorCode("nope"));
	});
});

describe("URLs", () => {
	it("knows web URLs", () => {
		assert.ok(isWebUrl("https://example.com/a?b=c"));
		assert.ok(isWebUrl("http://127.0.0.1:8080/"));
		assert.ok(!isWebUrl("file:///etc/hosts"));
		assert.ok(!isWebUrl("javascript:alert(1)"));
		assert.ok(!isWebUrl("not a url"));
		assert.ok(!isWebUrl(`https://example.com/${"a".repeat(5000)}`));
	});

	it("opens web URLs and about:blank only", () => {
		assert.ok(isOpenableUrl("about:blank"));
		assert.ok(isOpenableUrl("https://example.com"));
		assert.ok(!isOpenableUrl("chrome://settings"));
		assert.ok(!isOpenableUrl("data:text/html,hi"));
	});

	it("restores a tab at its web address, else blank", () => {
		assert.equal(restoredUrl("https://example.com/x"), "https://example.com/x");
		assert.equal(restoredUrl("chrome://newtab/"), "about:blank");
		assert.equal(restoredUrl("data:text/plain,hi"), "about:blank");
		assert.equal(restoredUrl(""), "about:blank");
	});

	it("builds and recognizes DevTools front-end pages", () => {
		const url = inspectorUrl(9222, "T1");
		assert.equal(
			url,
			"http://127.0.0.1:9222/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/T1",
		);
		assert.ok(isInspectorPage(url, 9222));
		assert.ok(isInspectorPage("devtools://devtools/bundled/inspector.html", null));
		assert.ok(!isInspectorPage(url, 9333));
		assert.ok(!isInspectorPage("https://example.com", 9222));
	});
});

describe("paths and files", () => {
	it("keeps file names to a plain base name", () => {
		assert.equal(safeFileName("report.pdf"), "report.pdf");
		assert.equal(safeFileName("../../etc/passwd"), "passwd");
		assert.equal(safeFileName("a\\b\\c.txt"), "c.txt");
		assert.equal(safeFileName(".."), "download");
		assert.equal(safeFileName(""), "download");
		assert.equal(safeFileName("x\0y"), "x_y");
		assert.equal(safeFileName("a".repeat(300)).length, 200);
	});

	it("knows when a path lies inside a root", () => {
		assert.ok(isPathInside("/data/root", "/data/root"));
		assert.ok(isPathInside("/data/root", "/data/root/a/b"));
		assert.ok(!isPathInside("/data/root", "/data/root-other"));
		assert.ok(!isPathInside("/data/root", "/data/root/../x"));
		assert.ok(!isPathInside("/data/root", "/etc"));
	});

	it("guesses MIME types by extension", () => {
		assert.equal(mimeTypeOf("a.JSON"), "application/json");
		assert.equal(mimeTypeOf("a.png"), "image/png");
		assert.equal(mimeTypeOf("noext"), "application/octet-stream");
	});
});

describe("CDP values", () => {
	it("maps console and log levels", () => {
		assert.equal(consoleLevel("error"), "error");
		assert.equal(consoleLevel("assert"), "error");
		assert.equal(consoleLevel("warning"), "warning");
		assert.equal(consoleLevel("warn"), "warning");
		assert.equal(consoleLevel("verbose"), "debug");
		assert.equal(consoleLevel("info"), "info");
		assert.equal(consoleLevel("table"), "log");
	});

	it("maps dialog types", () => {
		assert.equal(dialogType("prompt"), "prompt");
		assert.equal(dialogType("beforeunload"), "beforeunload");
		assert.equal(dialogType("weird"), "alert");
	});

	it("recognizes target infos", () => {
		assert.ok(isTargetInfo({ targetId: "T1", type: "page", url: "", title: "" }));
		assert.ok(!isTargetInfo({ targetId: "T1", type: "page" }));
		assert.ok(!isTargetInfo(null));
	});

	it("clips long text and says how much was cut", () => {
		assert.equal(clip("short", 10), "short");
		assert.equal(clip("abcdefghij", 4), "abcd... (6 more)");
	});
});
