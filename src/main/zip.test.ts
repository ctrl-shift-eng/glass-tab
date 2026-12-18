import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { makeZip, tempDir } from "./fakes.test.js";
import { crc32, entryData, extractZip, readZipEntries, ZipError } from "./zip.js";

const root = tempDir("zip");
after(root.done);

function write(name: string, zip: Buffer): string {
	const file = join(root.dir, name);
	writeFileSync(file, zip);
	return file;
}

describe("zip", () => {
	it("computes the standard CRC-32", () => {
		assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
		assert.equal(crc32(Buffer.alloc(0)), 0);
	});

	it("reads entries, stored and deflated", () => {
		const zip = makeZip([
			{ name: "dir/" },
			{ name: "dir/a.txt", data: "hello" },
			{ name: "dir/b.txt", data: "world".repeat(100), store: true },
		]);
		const entries = readZipEntries(zip);
		assert.deepEqual(
			entries.map((e) => [e.name, e.method, e.directory]),
			[
				["dir/", 0, true],
				["dir/a.txt", 8, false],
				["dir/b.txt", 0, false],
			],
		);
		assert.equal(entryData(zip, entries[1] as (typeof entries)[number]).toString(), "hello");
	});

	it("extracts files with their modes, and links last", () => {
		const zip = makeZip([
			{ name: "app/bin/run", data: "#!/bin/sh\necho hi\n", mode: 0o100755 },
			{ name: "app/lib/data.txt", data: "data" },
			{ name: "app/current", data: "lib", mode: 0o120777 },
		]);
		const dest = join(root.dir, "out1");
		const count = extractZip(write("one.zip", zip), dest);
		assert.equal(count, 3);
		assert.equal(statSync(join(dest, "app/bin/run")).mode & 0o777, 0o755);
		assert.equal(readFileSync(join(dest, "app/lib/data.txt"), "utf8"), "data");
		assert.ok(lstatSync(join(dest, "app/current")).isSymbolicLink());
		assert.equal(readlinkSync(join(dest, "app/current")), "lib");
		assert.equal(readFileSync(join(dest, "app/current/data.txt"), "utf8"), "data");
	});

	it("refuses entries that would land outside the destination", () => {
		const dest = join(root.dir, "out2");
		assert.throws(
			() => extractZip(write("slip.zip", makeZip([{ name: "../escape.txt", data: "x" }])), dest),
			ZipError,
		);
		assert.ok(!existsSync(join(root.dir, "escape.txt")));
		assert.throws(
			() => extractZip(write("abs.zip", makeZip([{ name: "/tmp/abs.txt", data: "x" }])), dest),
			ZipError,
		);
	});

	it("refuses links that point outside the destination", () => {
		const dest = join(root.dir, "out3");
		const zip = makeZip([{ name: "evil", data: "../../outside", mode: 0o120777 }]);
		assert.throws(() => extractZip(write("link.zip", zip), dest), /link outside/);
	});

	it("refuses a corrupt entry and a file that is not a zip", () => {
		const zip = makeZip([{ name: "a.txt", data: "hello", store: true }]);
		const corrupt = Buffer.from(zip);
		const at = corrupt.indexOf("hello");
		corrupt[at] = "j".charCodeAt(0);
		assert.throws(() => extractZip(write("bad.zip", corrupt), join(root.dir, "out4")), /CRC/);
		assert.throws(() => readZipEntries(Buffer.from("plain text, not a zip")), /not a zip/);
	});
});
