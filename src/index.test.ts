import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { helpText, runCli, VERSION, versionLine } from "./index.js";

describe("cli", () => {
	it("prints the version", () => {
		for (const flag of ["-v", "--version", "version"]) {
			const result = runCli([flag]);
			assert.equal(result.code, 0);
			assert.equal(result.stdout, "GlassTab v0.1.0\n");
		}
	});

	it("prints help by default", () => {
		const result = runCli([]);
		assert.equal(result.code, 0);
		assert.equal(result.stdout, `${helpText()}\n`);
		assert.match(result.stdout, /Usage: glasstab/);
		assert.match(result.stdout, /Ctrl Shift Engineering/);
	});

	it("rejects unknown commands", () => {
		const result = runCli(["nope"]);
		assert.equal(result.code, 2);
		assert.match(result.stderr, /unknown command "nope"/);
	});

	it("matches the package version", () => {
		const pkg: unknown = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		assert.ok(pkg !== null && typeof pkg === "object" && "version" in pkg);
		assert.equal(pkg.version, VERSION);
		assert.equal(versionLine(), `GlassTab v${VERSION}`);
	});
});
