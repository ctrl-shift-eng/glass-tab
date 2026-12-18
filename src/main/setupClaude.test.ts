import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import { bundledSkills, SERVER_NAME, serverEntry, setupClaude } from "./setupClaude.js";

const root = tempDir("setup-claude");
after(root.done);
let n = 0;

function place(): { config: string; skills: string } {
	const dir = join(root.dir, `case-${++n}`);
	mkdirSync(dir, { recursive: true });
	return { config: join(dir, "claude.json"), skills: join(dir, "skills") };
}

describe("setupClaude", () => {
	it("bundles both skills, each with a SKILL.md", () => {
		for (const skill of ["gtab", "page-plugin"]) {
			const text = readFileSync(join(bundledSkills(), skill, "SKILL.md"), "utf8");
			assert.match(text, new RegExp(`^---\\nname: ${skill}\\n`));
		}
	});

	it("writes nothing with dryRun, and says what it would do", () => {
		const at = place();
		const result = setupClaude({ claudeConfig: at.config, skillsDir: at.skills, dryRun: true });
		assert.equal(result.dryRun, true);
		assert.equal(result.config.action, "created");
		assert.ok(result.skills.length >= 2);
		assert.ok(result.skills.every((s) => s.action === "created"));
		assert.equal(existsSync(at.config), false);
		assert.equal(existsSync(at.skills), false);
	});

	it("registers the server and installs the skills, keeping other settings, then changes nothing", () => {
		const at = place();
		writeFileSync(
			at.config,
			JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }),
			{ mode: 0o600 },
		);
		const first = setupClaude({
			claudeConfig: at.config,
			skillsDir: at.skills,
			bin: "/usr/local/bin/glasstab",
			home: "/data/glasstab",
		});
		assert.equal(first.config.action, "updated");
		const config = JSON.parse(readFileSync(at.config, "utf8")) as Record<string, unknown>;
		assert.equal(config.theme, "dark");
		assert.deepEqual(config.mcpServers, {
			other: { command: "x" },
			[SERVER_NAME]: {
				type: "stdio",
				command: "/usr/local/bin/glasstab",
				args: ["mcp"],
				env: { GLASSTAB_HOME: "/data/glasstab" },
			},
		});
		assert.equal(statSync(at.config).mode & 0o777, 0o600);
		assert.equal(
			readFileSync(join(at.skills, "gtab", "SKILL.md"), "utf8"),
			readFileSync(join(bundledSkills(), "gtab", "SKILL.md"), "utf8"),
		);
		assert.ok(existsSync(join(at.skills, "page-plugin", "SKILL.md")));

		const again = setupClaude({
			claudeConfig: at.config,
			skillsDir: at.skills,
			bin: "/usr/local/bin/glasstab",
			home: "/data/glasstab",
		});
		assert.equal(again.config.action, "unchanged");
		assert.ok(again.skills.every((s) => s.action === "unchanged"));
	});

	it("updates a skill a person changed, and a server entry that differs", () => {
		const at = place();
		setupClaude({ claudeConfig: at.config, skillsDir: at.skills });
		writeFileSync(join(at.skills, "gtab", "SKILL.md"), "old");
		const result = setupClaude({ claudeConfig: at.config, skillsDir: at.skills, bin: "gt" });
		assert.equal(result.config.action, "updated");
		assert.deepEqual(
			result.skills.filter((s) => s.action === "updated").map((s) => s.path),
			[join(at.skills, "gtab", "SKILL.md")],
		);
		assert.notEqual(readFileSync(join(at.skills, "gtab", "SKILL.md"), "utf8"), "old");
	});

	it("refuses a config that is not a JSON object", () => {
		const at = place();
		writeFileSync(at.config, "[1, 2]");
		assert.throws(
			() => setupClaude({ claudeConfig: at.config, skillsDir: at.skills }),
			/not a JSON object/,
		);
	});

	it("leaves GLASSTAB_HOME out when the home is the default", () => {
		assert.deepEqual(serverEntry("glasstab"), {
			type: "stdio",
			command: "glasstab",
			args: ["mcp"],
			env: {},
		});
	});
});
