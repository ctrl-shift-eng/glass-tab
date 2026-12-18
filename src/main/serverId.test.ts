import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import { SERVER_ID, SERVER_ID_FILE, serverIdentity } from "./serverId.js";

const root = tempDir("server-id");
after(root.done);
let n = 0;

function state(): string {
	const dir = join(root.dir, `state-${++n}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

describe("serverIdentity", () => {
	it("makes an id once, owner only, and keeps it", () => {
		const s = state();
		const id = serverIdentity(s);
		assert.match(id, SERVER_ID);
		assert.equal(serverIdentity(s), id);
		assert.equal(readFileSync(join(s, SERVER_ID_FILE), "utf8"), `${id}\n`);
		assert.equal(statSync(join(s, SERVER_ID_FILE)).mode & 0o777, 0o600);
		assert.notEqual(serverIdentity(state()), id);
	});

	it("refuses a file that holds no valid id", () => {
		const s = state();
		writeFileSync(join(s, SERVER_ID_FILE), "not-an-id\n");
		assert.throws(() => serverIdentity(s), /no valid daemon id/);
		writeFileSync(join(s, SERVER_ID_FILE), "");
		assert.throws(() => serverIdentity(s), /no valid daemon id/);
	});
});
