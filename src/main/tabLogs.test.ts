import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ConsoleEntry, DownloadRecord } from "../domain/browser.js";
import { tempDir } from "./fakes.test.js";
import { TabLogs, tailJsonl } from "./tabLogs.js";

const root = tempDir("tab-logs");
after(root.done);
let n = 0;

function logs(overrides: Partial<ConstructorParameters<typeof TabLogs>[0]> = {}) {
	const dir = join(root.dir, `logs-${++n}`);
	const clock = { now: 1_000_000 };
	const made = new TabLogs({
		dir: join(dir, "tabs"),
		downloads: join(dir, "downloads", "downloads.jsonl"),
		flushMs: 60_000,
		now: () => clock.now,
		log: () => {},
		...overrides,
	});
	return {
		logs: made,
		dir: join(dir, "tabs"),
		downloads: join(dir, "downloads", "downloads.jsonl"),
		clock,
	};
}

function entry(seq: number, text = `line ${seq}`): ConsoleEntry {
	return { seq, at: seq, level: "log", source: "console", text };
}

describe("TabLogs", () => {
	it("buffers entries and reads the newest back, oldest first", () => {
		const t = logs();
		for (let i = 1; i <= 5; i++) t.logs.console("tab1", entry(i));
		t.logs.network("tab1", {
			seq: 1,
			id: "r1",
			url: "https://example.com",
			method: "GET",
			type: "Document",
			startedAt: 1,
			finished: true,
		});
		assert.deepEqual(
			(t.logs.read("tab1", "console", 3) as Array<ConsoleEntry>).map((e) => e.seq),
			[3, 4, 5],
		);
		assert.equal(t.logs.read("tab1", "network", 10).length, 1);
		assert.equal(statSync(join(t.dir, "tab1", "console.jsonl")).mode & 0o777, 0o600);
		t.logs.dispose();
	});

	it("ignores ids that are not tab ids", () => {
		const t = logs();
		t.logs.console("../evil", entry(1));
		t.logs.flush();
		assert.deepEqual(readdirSync(t.dir), []);
		assert.deepEqual(t.logs.read("../evil", "console", 5), []);
		t.logs.dispose();
	});

	it("rotates a log at its cap and reads across the rotation", () => {
		const t = logs({ maxBytes: 200 });
		for (let i = 1; i <= 10; i++) {
			t.logs.console("tab1", entry(i, "x".repeat(40)));
			t.logs.flush();
		}
		assert.ok(existsSync(join(t.dir, "tab1", "console.1.jsonl")));
		const all = t.logs.read("tab1", "console", 100) as Array<ConsoleEntry>;
		assert.equal(all.at(-1)?.seq, 10);
		assert.ok(all.length < 10);
		t.logs.dispose();
	});

	it("marks closed tabs and sweeps them by age and count", () => {
		const t = logs({ keepClosed: 1, keepClosedMs: 1000 });
		for (const id of ["a", "b", "c"]) {
			t.logs.console(id, entry(1));
			t.logs.flush();
		}
		t.logs.closed("a");
		t.clock.now += 10;
		t.logs.closed("b");
		assert.ok(existsSync(join(t.dir, "a", "closed")));
		// "c" is open; "b" is the newest closed; "a" is beyond the count.
		assert.deepEqual(t.logs.sweep(new Set(["c"])), ["a"]);
		t.clock.now += 2000;
		assert.deepEqual(t.logs.sweep(new Set(["c"])), ["b"]);
		assert.deepEqual(readdirSync(t.dir), ["c"]);
		t.logs.dispose();
	});

	it("clears a reopened tab's closed marker", () => {
		const t = logs();
		t.logs.console("a", entry(1));
		t.logs.closed("a");
		t.logs.opened("a");
		assert.ok(!existsSync(join(t.dir, "a", "closed")));
		assert.equal(t.logs.tabs()[0]?.closedAt, undefined);
		t.logs.dispose();
	});

	it("keeps a bounded downloads log, newest first", () => {
		const t = logs({ maxBytes: 1200 });
		for (let i = 1; i <= 10; i++) {
			const record: DownloadRecord = {
				at: i,
				tabId: "a",
				id: `a-dl-${i}`,
				url: "https://example.com/f",
				name: `f${i}.txt`,
				path: `/downloads/a-dl-${i}/f${i}.txt`,
				bytes: i,
				mimeType: "text/plain",
				state: "completed",
			};
			t.logs.download(record);
		}
		const newest = t.logs.downloads(3);
		assert.deepEqual(
			newest.map((d) => d.id),
			["a-dl-10", "a-dl-9", "a-dl-8"],
		);
		assert.ok(statSync(t.downloads).size <= 1200 + 200);
		t.logs.dispose();
	});
});

describe("tailJsonl", () => {
	it("skips lines that do not parse", () => {
		const dir = join(root.dir, "tail");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "x.jsonl");
		writeFileSync(file, '{"a":1}\nnot json\n{"a":2}\n\n');
		assert.deepEqual(tailJsonl(file, 5), [{ a: 1 }, { a: 2 }]);
		assert.deepEqual(tailJsonl(join(dir, "missing"), 5), []);
	});
});
