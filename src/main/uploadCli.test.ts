import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Endpoint } from "./daemonClient.js";
import { tempDir } from "./fakes.test.js";
import { PIECE, uploadFiles, uploadRequestProblem } from "./uploadCli.js";

const root = tempDir("upload-cli");
after(root.done);

const endpoint: Endpoint = {
	url: "http://127.0.0.1:1/mcp",
	token: String(process.pid),
	port: 1,
	pid: 1,
};

function recorder(): {
	calls: Array<{ name: string; args: Record<string, unknown> }>;
	call: (
		e: Endpoint,
		name: string,
		args: Record<string, unknown>,
	) => Promise<Record<string, unknown>>;
} {
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	let next = 0;
	return {
		calls,
		async call(_e, name, args) {
			calls.push({ name, args });
			if (name === "stage_browser_file") return { fileId: args.fileId ?? `s${++next}` };
			return { uploaded: (args.fileIds as Array<string>).length, warnings: [] };
		},
	};
}

describe("uploadRequestProblem", () => {
	it("checks the command line", () => {
		assert.match(String(uploadRequestProblem({ files: [] })), /at least one/);
		assert.match(String(uploadRequestProblem({ files: ["a", "b"], name: "x" })), /one file/);
		assert.match(String(uploadRequestProblem({ files: ["a"], name: "../x" })), /plain file name/);
		assert.match(String(uploadRequestProblem({ files: ["a"], selector: "#f" })), /need --tab/);
		assert.match(
			String(uploadRequestProblem({ files: ["a"], tab: "t1", selector: "#f", ref: "r.1.2" })),
			/not both/,
		);
		assert.match(String(uploadRequestProblem({ files: ["a"], nth: 1 })), /--nth needs/);
		assert.equal(uploadRequestProblem({ files: ["a"], tab: "t1", selector: "#f", nth: 0 }), null);
		assert.equal(uploadRequestProblem({ files: ["a"] }), null);
	});
});

describe("uploadFiles", () => {
	it("stages a file and prints its id when no input is named", async () => {
		const file = join(root.dir, "note.txt");
		writeFileSync(file, "hello");
		const r = recorder();
		const result = await uploadFiles(endpoint, { files: [file] }, r.call);
		assert.deepEqual(result, {
			staged: [{ fileId: "s1", name: "note.txt", bytes: 5, path: file }],
		});
		assert.deepEqual(r.calls, [
			{
				name: "stage_browser_file",
				args: { name: "note.txt", data: Buffer.from("hello").toString("base64") },
			},
		]);
	});

	it("sends a large file in pieces with offsets, then puts the files in the input", async () => {
		const big = join(root.dir, "big.bin");
		writeFileSync(big, Buffer.alloc(PIECE + 10, 7));
		const empty = join(root.dir, "empty.txt");
		writeFileSync(empty, "");
		const r = recorder();
		const result = await uploadFiles(
			endpoint,
			{ files: [big, empty], tab: "t1", selector: "#up", nth: 1 },
			r.call,
		);
		assert.deepEqual(
			r.calls.map((c) => [c.name, c.args.fileId ?? null, c.args.offset ?? null]),
			[
				["stage_browser_file", null, null],
				["stage_browser_file", "s1", PIECE],
				["stage_browser_file", null, null],
				["upload_browser_files", null, null],
			],
		);
		assert.deepEqual(r.calls[3]?.args, {
			tabId: "t1",
			selector: "#up",
			nth: 1,
			fileIds: ["s1", "s2"],
		});
		assert.deepEqual(
			result.staged.map((s) => s.bytes),
			[PIECE + 10, 0],
		);
		assert.deepEqual(result.uploaded, { uploaded: 2, warnings: [] });
	});

	it("names the file as asked, and refuses a bad request before reading anything", async () => {
		const file = join(root.dir, "draft.txt");
		writeFileSync(file, "x");
		const r = recorder();
		const result = await uploadFiles(endpoint, { files: [file], name: "final.txt" }, r.call);
		assert.equal(result.staged[0]?.name, "final.txt");
		await assert.rejects(
			uploadFiles(endpoint, { files: [join(root.dir, "missing")], selector: "#f" }, r.call),
			/need --tab/,
		);
	});
});
