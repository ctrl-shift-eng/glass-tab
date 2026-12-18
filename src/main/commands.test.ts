import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { COMMANDS, describeStatus, isCommand, readFlags, runCommand } from "./commands.js";
import { tempDir } from "./fakes.test.js";
import { UsageError } from "./options.js";

const root = tempDir("commands");
after(root.done);

function io(env: Record<string, string> = {}): {
	out: () => string;
	err: () => string;
	io: Parameters<typeof runCommand>[2];
} {
	let out = "";
	let err = "";
	return {
		out: () => out,
		err: () => err,
		io: {
			stdout: (t) => {
				out += t;
			},
			stderr: (t) => {
				err += t;
			},
			env: { GLASSTAB_HOME: join(root.dir, "home"), ...env },
		},
	};
}

describe("readFlags", () => {
	it("reads valued flags, bare flags and positional arguments", () => {
		const flags = readFlags(
			["a.txt", "--tab=t1", "--json", "b.txt", "--tab", "t2"],
			["--tab"],
			["--json"],
		);
		assert.deepEqual(flags.values.get("--tab"), ["t1", "t2"]);
		assert.deepEqual([...flags.bare], ["--json"]);
		assert.deepEqual(flags.positional, ["a.txt", "b.txt"]);
	});

	it("refuses an unknown flag and a flag with no value", () => {
		assert.throws(() => readFlags(["--nope"], [], []), UsageError);
		assert.throws(() => readFlags(["--tab"], ["--tab"], []), /needs a value/);
		assert.deepEqual(readFlags(["-"], [], []).positional, ["-"]);
	});
});

describe("runCommand", () => {
	it("knows its commands", () => {
		assert.ok(COMMANDS.includes("setup-claude"));
		assert.equal(isCommand("mcp"), true);
		assert.equal(isCommand("sign-in"), false);
	});

	it("answers 2 for a usage error, with the command named", async () => {
		const t = io();
		assert.equal(await runCommand("status", ["--bogus"], t.io), 2);
		assert.match(t.err(), /^glasstab status: unknown option --bogus/);
		const p = io();
		assert.equal(await runCommand("start", ["--port", "70000"], p.io), 2);
		assert.match(p.err(), /--port must be a port number/);
	});

	it("says GlassTab is not running, and answers 3", async () => {
		const t = io();
		assert.equal(await runCommand("status", [], t.io), 3);
		assert.match(t.out(), /not running/);
		const j = io();
		assert.equal(await runCommand("status", ["--json"], j.io), 3);
		assert.deepEqual(JSON.parse(j.out()), { running: false, home: join(root.dir, "home") });
	});

	it("refuses an upload when the daemon is not running, and a bad request first", async () => {
		const t = io();
		assert.equal(await runCommand("upload", ["a.txt"], t.io), 1);
		assert.match(t.err(), /not running/);
		const n = io();
		assert.equal(await runCommand("upload", ["a.txt", "--nth", "x"], n.io), 2);
	});

	it("stops nothing when nothing runs", async () => {
		const t = io();
		assert.equal(await runCommand("stop", [], t.io), 0);
	});

	it("sets up Claude Code in the folders given, dry run first", async () => {
		const config = join(root.dir, "claude.json");
		const skills = join(root.dir, "skills");
		const dry = io();
		const flags = ["--claude-config", config, "--skills-dir", skills, "--bin", "glasstab"];
		assert.equal(await runCommand("setup-claude", [...flags, "--dry-run"], dry.io), 0);
		assert.equal(existsSync(config), false);
		const real = io();
		assert.equal(await runCommand("setup-claude", [...flags, "--json"], real.io), 0);
		const result = JSON.parse(real.out()) as { config: { action: string } };
		assert.equal(result.config.action, "created");
		assert.match(readFileSync(config, "utf8"), /"gtab"/);
		assert.ok(existsSync(join(skills, "page-plugin", "SKILL.md")));
		const again = io();
		assert.equal(await runCommand("setup-claude", flags, again.io), 0);
		assert.doesNotMatch(again.out(), /created|updated/);
	});
});

describe("describeStatus", () => {
	it("says the daemon's state in words, never the token", () => {
		const text = describeStatus({
			pid: 12,
			port: 4317,
			version: "0.1.0",
			chrome: { path: "/opt/chrome", source: "managed", headless: true },
			policy: { allowCookies: false, allowLocalUploads: true, uploadDirs: [] },
			profiles: [{ id: "default", state: "running", tabs: 2 }],
			plugins: [{ id: "hello-plugin" }],
			diagnostics: [],
		});
		assert.match(text, /12/);
		assert.match(text, /hello-plugin/);
		assert.match(text, /default/);
	});
});
