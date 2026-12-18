import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir, until } from "./fakes.test.js";
import { parseTabs, readTabs, savedProfile, TabsSaver, unopened, writeTabs } from "./tabsFile.js";

const root = tempDir("tabs-file");
after(root.done);

describe("tabs.json", () => {
	it("keeps only well-formed tabs, each id once", () => {
		const parsed = parseTabs(
			JSON.stringify({
				tabs: [
					{ id: "a1", url: "https://example.com/a", targetId: "T-1" },
					{ id: "a1", url: "https://example.com/dup" },
					{ id: "BAD", url: "https://example.com" },
					{ id: "b2", url: "chrome://newtab/", profile: "work", pending: true },
					{ id: "c3", url: "https://example.com/c", profile: "default" },
					{ id: "d4", url: "https://example.com/d", profile: "../x" },
					{ id: "e5", url: 5 },
					{ id: "f6", url: "https://example.com/f", targetId: "bad/target" },
				],
				focused: "b2",
			}),
		);
		assert.deepEqual(parsed, {
			tabs: [
				{ id: "a1", url: "https://example.com/a", targetId: "T-1" },
				{ id: "b2", url: "about:blank", profile: "work", pending: true },
				{ id: "c3", url: "https://example.com/c" },
				{ id: "f6", url: "https://example.com/f" },
			],
			focused: "b2",
		});
	});

	it("reads a missing or broken file as no tabs", () => {
		assert.deepEqual(readTabs(join(root.dir, "missing.json")), { tabs: [], focused: null });
		const broken = join(root.dir, "broken.json");
		writeFileSync(broken, "{");
		assert.deepEqual(readTabs(broken), { tabs: [], focused: null });
		assert.deepEqual(parseTabs(JSON.stringify({ tabs: [], focused: "zz" })).focused, null);
	});

	it("writes atomically, owner only, naming only extra profiles", () => {
		const file = join(root.dir, "nested", "tabs.json");
		writeTabs(file, {
			tabs: [
				{ id: "a1", url: "https://example.com", profile: "default" },
				{ id: "b2", url: "https://example.org", profile: "work" },
			],
			focused: "a1",
		});
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.ok(!existsSync(`${file}.${process.pid}.tmp`));
		const raw = JSON.parse(readFileSync(file, "utf8")) as { tabs: Array<Record<string, unknown>> };
		assert.equal(raw.tabs[0]?.profile, undefined);
		assert.equal(raw.tabs[1]?.profile, "work");
		assert.deepEqual(readTabs(file).tabs.map(savedProfile), ["default", "work"]);
	});

	it("finds the saved tabs a new Chrome did not open again", () => {
		assert.deepEqual(
			unopened([{ id: "a" }, { id: "b" }, { id: "c" }], [{ id: "b" }]).map((t) => t.id),
			["a", "c"],
		);
	});

	it("saves debounced, and once more when stopped, then never again", async () => {
		const file = join(root.dir, "saver.json");
		let tabs = [{ id: "a1", url: "https://example.com" }];
		const saver = new TabsSaver(
			file,
			() => ({ tabs, focused: null }),
			10,
			() => {},
		);
		saver.changed();
		saver.changed();
		await until(() => existsSync(file));
		assert.equal(readTabs(file).tabs.length, 1);
		tabs = [...tabs, { id: "b2", url: "https://example.org" }];
		saver.stop();
		assert.equal(readTabs(file).tabs.length, 2);
		tabs = [];
		saver.changed();
		saver.save();
		assert.equal(readTabs(file).tabs.length, 2);
	});
});
