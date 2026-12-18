import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import { ItemRefused, ItemStore, platformThumbnail, type Thumbnail } from "./store.js";

const root = tempDir("store");
after(root.done);

/** A 2 x 3 PNG's first 24 bytes: enough for its type and size. */
const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2,
	0, 0, 0, 3,
]);

let n = 0;
function store(options: { thumbnail?: (bytes: Uint8Array) => Promise<Thumbnail | null> } = {}) {
	let clock = 1000;
	return new ItemStore(join(root.dir, `items-${n++}`), {
		thumbnail: options.thumbnail ?? (() => Promise.resolve(null)),
		now: () => clock++,
		log: () => {},
	});
}

describe("the item store", () => {
	it("saves an item of text, bytes and a copied file, and reads it back", async () => {
		const s = store();
		const source = join(root.dir, "download.csv");
		writeFileSync(source, "a,b\n1,2\n");
		const saved = await s.saveItem(
			"hello",
			{
				collection: { id: "pages", title: "Pages" },
				itemId: "one",
				kind: "files",
				title: "One",
				files: [
					{ path: "summary.md", text: "# One\n" },
					{ path: "raw/data.bin", bytes: new Uint8Array([1, 2, 3]) },
					{ path: "table.csv", file: source },
				],
				main: "summary.md",
				sourceUrl: "https://example.com/",
				meta: { headings: "3" },
			},
			"work",
		);
		assert.equal(saved.id, "hello/pages/one");
		assert.deepEqual(
			saved.files.map((f) => [f.path, f.contentType, f.size]),
			[
				["summary.md", "text/markdown", 6],
				["raw/data.bin", "application/octet-stream", 3],
				["table.csv", "text/csv", 8],
			],
		);
		const found = s.readItem("hello/pages/one");
		assert.ok(found);
		assert.equal(found.dir, saved.dir);
		assert.equal(found.record.title, "One");
		assert.equal(found.record.collection.title, "Pages");
		assert.equal(found.record.profile, "work");
		assert.equal(found.record.sourceUrl, "https://example.com/");
		assert.deepEqual(found.record.meta, { headings: "3" });
		assert.equal(
			readFileSync(s.filePath("hello/pages/one", "summary.md") ?? "", "utf8"),
			"# One\n",
		);
		assert.equal(s.filePath("hello/pages/one", "../item.json"), null);
		assert.equal(s.filePath("hello/pages/one", "missing.txt"), null);
	});

	it("gives an item a new id and the default collection when none is named", async () => {
		const s = store();
		const saved = await s.saveItem("hello", {
			kind: "message",
			title: "Note",
			files: [{ path: "note.txt", text: "hi" }],
		});
		assert.match(saved.id, /^hello\/default\/[a-z0-9]+-[0-9a-f]{8}$/);
		assert.equal(s.readItem(saved.id)?.record.collection.title, "default");
	});

	it("replaces an item saved again whole", async () => {
		const s = store();
		const item = { itemId: "same", kind: "files" as const, title: "First" };
		await s.saveItem("hello", { ...item, files: [{ path: "a.txt", text: "a" }] });
		const again = await s.saveItem("hello", {
			...item,
			title: "Second",
			files: [{ path: "b.txt", text: "b" }],
		});
		assert.equal(existsSync(join(again.dir, "a.txt")), false);
		assert.equal(s.readItem(again.id)?.record.title, "Second");
		assert.equal(s.listItems().length, 1);
	});

	it("refuses unsafe or unsound items, saying why", async () => {
		const s = store();
		const base = { kind: "files" as const, title: "T", files: [{ path: "a.txt", text: "a" }] };
		const cases: Array<[string, unknown, RegExp]> = [
			["Bad", base, /not a plugin id/],
			["hello", { ...base, collection: { id: "../up" } }, /collection\.id/],
			["hello", { ...base, itemId: "../escape" }, /itemId/],
			["hello", { ...base, kind: "model" }, /kind/],
			["hello", { ...base, files: [] }, /at least one file/],
			["hello", { ...base, files: [{ path: "../x", text: "" }] }, /not a plain path/],
			["hello", { ...base, files: [{ path: "/etc/x", text: "" }] }, /not a plain path/],
			["hello", { ...base, files: [{ path: "item.json", text: "" }] }, /not a plain path/],
			[
				"hello",
				{
					...base,
					files: [
						{ path: "a.txt", text: "" },
						{ path: "a.txt", text: "" },
					],
				},
				/given twice/,
			],
			["hello", { ...base, files: [{ path: "a.txt" }] }, /give bytes, text or file/],
			["hello", { ...base, files: [{ path: "a.txt", file: "/no/such/file" }] }, /is not a file/],
			["hello", { ...base, main: "missing.txt" }, /main missing\.txt/],
			[
				"hello",
				{ ...base, files: Array.from({ length: 33 }, (_, i) => ({ path: `f${i}`, text: "" })) },
				/at most 32/,
			],
		];
		for (const [plugin, item, error] of cases)
			await assert.rejects(
				s.saveItem(plugin, item as never),
				(e: unknown) => e instanceof ItemRefused && error.test(e.message),
				String(error),
			);
		assert.equal(s.listItems().length, 0);
	});

	it("lists items newest first, filtered", async () => {
		const s = store();
		await s.saveItem("hello", {
			itemId: "a",
			kind: "files",
			title: "A",
			files: [{ path: "x.txt", text: "" }],
		});
		await s.saveItem("hello", {
			collection: { id: "other" },
			itemId: "b",
			kind: "message",
			title: "B",
			files: [{ path: "x.txt", text: "" }],
		});
		await s.saveItem(
			"second",
			{ itemId: "c", kind: "files", title: "C", files: [{ path: "x.txt", text: "" }] },
			"work",
		);
		assert.deepEqual(
			s.listItems().map((e) => e.id),
			["second/default/c", "hello/other/b", "hello/default/a"],
		);
		assert.deepEqual(
			s.listItems({ plugin: "hello" }).map((e) => e.itemId),
			["b", "a"],
		);
		assert.deepEqual(
			s.listItems({ kind: "message" }).map((e) => e.itemId),
			["b"],
		);
		assert.deepEqual(
			s.listItems({ profile: "work" }).map((e) => e.itemId),
			["c"],
		);
		assert.deepEqual(
			s.listItems({ profile: "default" }).map((e) => e.itemId),
			["b", "a"],
		);
		assert.equal(s.listItems({ limit: 1 }).length, 1);
		assert.equal(s.listItems({ since: 1_000_000 }).length, 0);
	});

	it("skips a torn index line", async () => {
		const s = store();
		await s.saveItem("hello", {
			itemId: "a",
			kind: "files",
			title: "A",
			files: [{ path: "x.txt", text: "" }],
		});
		writeFileSync(
			join(s.dir, "index.jsonl"),
			`${readFileSync(join(s.dir, "index.jsonl"), "utf8")}{"id":`,
			{
				flag: "w",
			},
		);
		assert.equal(s.listItems().length, 1);
	});

	it("reads nothing for ids that are not store ids", () => {
		const s = store();
		assert.equal(s.readItem("../../etc"), null);
		assert.equal(s.readItem("hello/pages"), null);
		assert.equal(s.readItem("hello/pages/none"), null);
		assert.equal(s.readItem("local/shots/Front"), null);
	});

	it("keeps an image an agent sent as local/<collection>/<name>, with a thumbnail when one is made", async () => {
		const s = store({
			thumbnail: () =>
				Promise.resolve({ jpeg: new Uint8Array([0xff, 0xd8, 0xff]), width: 2, height: 3 }),
		});
		const saved = await s.keepImage({ collection: "shots", name: "front", bytes: PNG });
		assert.equal(saved.id, "local/shots/front");
		const found = s.readItem(saved.id);
		assert.ok(found);
		assert.equal(found.record.kind, "image");
		assert.equal(found.record.main, "image.png");
		assert.equal(found.record.thumb, "thumb.jpg");
		assert.equal(found.record.width, 2);
		assert.equal(found.record.height, 3);
		assert.deepEqual(found.record.meta, { source: "keep_image" });
		assert.equal(s.imagePath(saved.id), join(found.dir, "image.png"));
		assert.ok(existsSync(join(found.dir, "thumb.jpg")));
	});

	it("keeps an image without a thumbnail when none can be made, its size read from its header", async () => {
		const s = store({ thumbnail: () => Promise.reject(new Error("no sips here")) });
		const saved = await s.keepImage({ collection: "shots", name: "side", bytes: PNG });
		const found = s.readItem(saved.id);
		assert.equal(found?.record.thumb, undefined);
		assert.equal(found?.record.width, 2);
		assert.equal(existsSync(join(saved.dir, "thumb.jpg")), false);
	});

	it("refuses an image that is not one, or a name that is not plain", async () => {
		const s = store();
		await assert.rejects(
			s.keepImage({ collection: "shots", name: "x", bytes: new Uint8Array([1, 2]) }),
			/not a PNG/,
		);
		await assert.rejects(
			s.keepImage({ collection: "Shots", name: "x", bytes: PNG }),
			/collection:/,
		);
		await assert.rejects(s.keepImage({ collection: "shots", name: "../x", bytes: PNG }), /name:/);
		assert.equal(s.imagePath("local/shots/x"), null);
	});

	it("makes thumbnails with sips only on macOS", async () => {
		assert.equal(await platformThumbnail("linux")(PNG), null);
		assert.equal(await platformThumbnail("win32")(PNG), null);
	});
});
