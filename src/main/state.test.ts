import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import {
	browserDir,
	downloadsDir,
	downloadsLog,
	ensureStateDir,
	itemsDir,
	logsDir,
	pluginStateDir,
	pluginsDir,
	runsDir,
	stateDir,
	tabsFile,
	tokenFile,
} from "./state.js";

const root = tempDir("state");
after(root.done);

describe("the data folder", () => {
	it("is ~/.glasstab unless GLASSTAB_HOME names another", () => {
		assert.equal(stateDir({}, "/home/someone"), join("/home/someone", ".glasstab"));
		assert.equal(
			stateDir({ GLASSTAB_HOME: "  " }, "/home/someone"),
			join("/home/someone", ".glasstab"),
		);
		assert.equal(stateDir({ GLASSTAB_HOME: "/srv/gt" }, "/home/someone"), "/srv/gt");
		assert.equal(stateDir({ GLASSTAB_HOME: "rel/dir" }, "/home/someone"), resolve("rel/dir"));
	});

	it("is made owner only", () => {
		const dir = join(root.dir, "made", "deep");
		assert.equal(ensureStateDir(dir), dir);
		assert.equal(statSync(dir).mode & 0o777, 0o700);
	});

	it("names each file inside it", () => {
		const s = "/data";
		assert.equal(tokenFile(s), join(s, "token"));
		assert.equal(browserDir(s), join(s, "browser"));
		assert.equal(logsDir(s), join(s, "logs", "tabs"));
		assert.equal(downloadsDir(s), join(s, "downloads"));
		assert.equal(downloadsLog(s), join(s, "downloads", "downloads.jsonl"));
		assert.equal(tabsFile(s), join(s, "tabs.json"));
		assert.equal(pluginsDir(s), join(s, "plugins"));
		assert.equal(pluginStateDir(s), join(s, "plugin-state"));
		assert.equal(itemsDir(s), join(s, "items"));
		assert.equal(runsDir(s), join(s, "runs"));
	});
});
