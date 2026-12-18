import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	boundedMeta,
	ITEM_LIMITS,
	isCollectionId,
	isItemId,
	isItemKind,
	isItemPath,
	isPluginId,
	isStoreItemId,
	itemTypeFor,
	itemTypeOf,
	newItemId,
	safeItemPath,
} from "./captureItems.js";

describe("captured items", () => {
	it("types files by their names, and an HTML page as opaque bytes", () => {
		assert.equal(itemTypeOf("a/summary.md"), "text/markdown");
		assert.equal(itemTypeOf("PAGE.JSON"), "application/json");
		assert.equal(itemTypeOf("shot.jpeg"), "image/jpeg");
		assert.equal(itemTypeOf("index.html"), "application/octet-stream");
		assert.equal(itemTypeOf("noext"), "application/octet-stream");
	});

	it("keeps a said type when it is known and says more than bytes", () => {
		assert.equal(itemTypeFor("data.bin", "application/json"), "application/json");
		assert.equal(itemTypeFor("data.png", "application/octet-stream"), "image/png");
		assert.equal(itemTypeFor("page.txt", "text/html"), "text/plain");
	});

	it("checks ids and paths as plain folder names", () => {
		assert.ok(isPluginId("hello-plugin"));
		assert.ok(!isPluginId("Hello"));
		assert.ok(!isPluginId("1abc"));
		assert.ok(isCollectionId("pages"));
		assert.ok(!isCollectionId(".hidden"));
		assert.ok(!isCollectionId(".."));
		assert.ok(!isCollectionId("a/b"));
		assert.ok(isItemId("lz3k-0a1b2c3d"));
		assert.ok(isItemId("file:42"));
		assert.ok(!isItemId(""));
		assert.ok(!isItemId("../x"));
		assert.ok(isStoreItemId("hello-plugin/pages/item1"));
		assert.ok(!isStoreItemId("hello-plugin/pages"));
		assert.ok(!isStoreItemId("hello-plugin/../item1"));
		assert.ok(isItemPath("v1/summary.md"));
		assert.ok(!isItemPath("../escape"));
		assert.ok(!isItemPath("/abs"));
		assert.ok(!isItemPath("a//b"));
		assert.ok(!isItemPath(".env"));
		assert.ok(isItemKind("files"));
		assert.ok(!isItemKind("model"));
	});

	it("makes safe item paths from any name", () => {
		assert.equal(safeItemPath("My Report (final).pdf"), "My-Report-final-.pdf");
		assert.equal(safeItemPath("../../etc/passwd"), "passwd");
		assert.equal(safeItemPath("C:\\temp\\shot.png"), "shot.png");
		assert.equal(safeItemPath(".hidden"), "hidden");
		assert.equal(safeItemPath("..."), "file");
		assert.equal(safeItemPath("", "fallback"), "fallback");
	});

	it("makes item ids that sort by time", () => {
		const a = newItemId(1_700_000_000_000, new Uint8Array([1, 2, 3, 4]));
		const b = newItemId(1_700_000_001_000, new Uint8Array([0, 0, 0, 0]));
		assert.equal(a, `${(1_700_000_000_000).toString(36)}-01020304`);
		assert.ok(isItemId(a) && isItemId(b));
		assert.ok(a < b);
	});

	it("bounds meta to plain text entries", () => {
		const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, "v"]));
		assert.equal(Object.keys(boundedMeta(many)).length, ITEM_LIMITS.meta);
		assert.deepEqual(boundedMeta({ a: "x", b: 2, c: null }), { a: "x" });
		assert.equal(boundedMeta({ long: "y".repeat(900) }).long?.length, ITEM_LIMITS.metaValue);
		assert.deepEqual(boundedMeta(null), {});
		assert.deepEqual(boundedMeta(["a"]), {});
	});
});
