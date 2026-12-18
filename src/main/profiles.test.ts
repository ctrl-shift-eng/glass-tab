import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BrowserError } from "../domain/browser.js";
import { tempDir } from "./fakes.test.js";
import {
	cleanLabel,
	createProfile,
	DEFAULT_PROFILE,
	deleteProfileFolder,
	hasProfile,
	listProfiles,
	parseProfiles,
	profileDir,
	profileHome,
	profileIdProblem,
	profilesFile,
	profileVersions,
	readProfiles,
	removeProfile,
} from "./profiles.js";

const root = tempDir("profiles");
after(root.done);
let n = 0;

function state(): string {
	return join(root.dir, `state-${++n}`);
}

function code(error: unknown): string {
	return error instanceof BrowserError ? error.code : "other";
}

describe("profile ids and labels", () => {
	it("validates profile ids", () => {
		for (const id of ["work", "a", "a1-b2", "0x", "a".repeat(32), DEFAULT_PROFILE])
			assert.equal(profileIdProblem(id), null, id);
		for (const id of ["", "-a", "Work", "a_b", "a".repeat(33), "../x", "a b", 7])
			assert.notEqual(profileIdProblem(id), null, String(id));
	});

	it("cleans labels to one trimmed line", () => {
		assert.equal(cleanLabel("  Work \n account  "), "Work account");
		assert.equal(cleanLabel("   "), undefined);
		assert.equal(cleanLabel(undefined), undefined);
		assert.equal(cleanLabel("x".repeat(100))?.length, 64);
	});

	it("lays out every profile, default included, under profiles/<id>/chrome", () => {
		assert.equal(profileDir("/g"), join("/g", "profiles", "default", "chrome"));
		assert.equal(profileDir("/g", "work"), join("/g", "profiles", "work", "chrome"));
		assert.equal(profileHome("/g", "work"), join("/g", "profiles", "work"));
	});
});

describe("the profile registry", () => {
	it("lists default first, then created profiles in order", () => {
		const s = state();
		assert.deepEqual(listProfiles(s), [{ id: DEFAULT_PROFILE, builtIn: true }]);
		const now = () => new Date("2026-12-18T10:00:00.000Z");
		createProfile(s, { id: "work", label: " Work ", now });
		createProfile(s, { id: "test", now });
		assert.deepEqual(listProfiles(s), [
			{ id: DEFAULT_PROFILE, builtIn: true },
			{ id: "work", label: "Work", createdAt: "2026-12-18T10:00:00.000Z", builtIn: false },
			{ id: "test", createdAt: "2026-12-18T10:00:00.000Z", builtIn: false },
		]);
		assert.ok(hasProfile(s, "work"));
		assert.ok(hasProfile(s, DEFAULT_PROFILE));
		assert.ok(!hasProfile(s, "nope"));
		assert.equal(statSync(profilesFile(s)).mode & 0o777, 0o600);
	});

	it("refuses bad, taken and built-in ids", () => {
		const s = state();
		createProfile(s, { id: "work" });
		assert.throws(
			() => createProfile(s, { id: "Bad Id" }),
			(e) => code(e) === "bad-profile",
		);
		assert.throws(
			() => createProfile(s, { id: "work" }),
			(e) => code(e) === "profile-exists",
		);
		assert.throws(
			() => createProfile(s, { id: DEFAULT_PROFILE }),
			(e) => code(e) === "profile-exists",
		);
	});

	it("removes extra profiles from the registry only", () => {
		const s = state();
		createProfile(s, { id: "work" });
		assert.equal(removeProfile(s, "work"), true);
		assert.equal(removeProfile(s, "work"), false);
		assert.throws(() => removeProfile(s, DEFAULT_PROFILE), BrowserError);
		assert.deepEqual(readProfiles(s), []);
	});

	it("reads a broken or hostile registry safely", () => {
		assert.deepEqual(parseProfiles("not json"), []);
		assert.deepEqual(parseProfiles(JSON.stringify({ profiles: "x" })), []);
		const parsed = parseProfiles(
			JSON.stringify({
				profiles: [
					{ id: "work", label: "W" },
					{ id: "work", label: "duplicate" },
					{ id: DEFAULT_PROFILE },
					{ id: "../escape" },
					null,
					{ id: "ok", createdAt: 5 },
				],
			}),
		);
		assert.deepEqual(parsed, [
			{ id: "work", label: "W", createdAt: "" },
			{ id: "ok", createdAt: "" },
		]);
	});

	it("writes the registry atomically, leaving no temporary file", () => {
		const s = state();
		createProfile(s, { id: "work" });
		const text = readFileSync(profilesFile(s), "utf8");
		assert.match(text, /"work"/);
		assert.ok(!existsSync(`${profilesFile(s)}.${process.pid}.tmp`));
	});
});

describe("deleting a profile folder", () => {
	it("deletes an extra profile's folder and nothing else", () => {
		const s = state();
		mkdirSync(profileDir(s, "work"), { recursive: true });
		writeFileSync(join(profileDir(s, "work"), "Cookies"), "x");
		assert.equal(
			deleteProfileFolder(s, "work", () => false),
			true,
		);
		assert.ok(!existsSync(profileHome(s, "work")));
		assert.equal(
			deleteProfileFolder(s, "work", () => false),
			false,
		);
	});

	it("never deletes default, a bad id, a running profile or a linked folder", () => {
		const s = state();
		mkdirSync(profileDir(s, "work"), { recursive: true });
		assert.throws(() => deleteProfileFolder(s, DEFAULT_PROFILE, () => false), BrowserError);
		assert.throws(
			() => deleteProfileFolder(s, "../x", () => false),
			(e) => code(e) === "bad-profile",
		);
		assert.throws(
			() => deleteProfileFolder(s, "work", () => true),
			(e) => code(e) === "busy",
		);
		const elsewhere = join(root.dir, `elsewhere-${n}`);
		mkdirSync(elsewhere, { recursive: true });
		symlinkSync(elsewhere, profileHome(s, "linked"));
		assert.throws(() => deleteProfileFolder(s, "linked", () => false), /not a profile folder/);
		assert.ok(existsSync(elsewhere));
	});
});

describe("profile versions", () => {
	it("collects the Last Version of every opened profile", () => {
		const s = state();
		createProfile(s, { id: "work" });
		createProfile(s, { id: "unopened" });
		mkdirSync(profileDir(s), { recursive: true });
		mkdirSync(profileDir(s, "work"), { recursive: true });
		writeFileSync(join(profileDir(s), "Last Version"), "130.0.6723.58");
		writeFileSync(join(profileDir(s, "work"), "Last Version"), "131.0.6778.85");
		assert.deepEqual(profileVersions(s).sort(), ["130.0.6723.58", "131.0.6778.85"]);
	});
});
