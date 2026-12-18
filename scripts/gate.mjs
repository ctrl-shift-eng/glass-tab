#!/usr/bin/env node
// The GlassTab gate. `--light` runs once per phase and per fix round; the
// full gate (no flag) adds smoke tests and an npm package check, and runs
// once before review and push. Prints a per-step summary and the failing
// step's output tail. Zero dependencies, Node 22+.
//
// Usage: node scripts/gate.mjs [--light] [--verbose]
//   GLASSTAB_SKIP_SMOKE=1  skip the smoke tests in the full gate

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = new Set(process.argv.slice(2));
const light = args.has("--light");
const verbose = args.has("--verbose");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const TAIL_LINES = 60;
// A step exits 77 to say it could not run on this machine (for example, no
// headless browser for a smoke test). The gate reports it as skipped.
const SKIP_CODE = 77;

const KIT_CLI = "vendor/cse-kit/bin/cse-kit.mjs";
// Web UI paths covered by the CSE design system. Later phases add the
// /status dashboard here.
const KIT_LINT_PATHS = [];

/** Runs one command and returns its status and combined output. */
function exec(command, commandArgs) {
	const result = spawnSync(command, commandArgs, {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
		maxBuffer: 256 * 1024 * 1024,
	});
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? String(result.error) : ""}`;
	return { status: result.status ?? 1, output, stdout: result.stdout ?? "" };
}

function tail(text, lines) {
	const all = text.trimEnd().split("\n");
	return all.slice(-lines).join("\n");
}

/** Smoke test files: test/smoke*.mjs and compiled .test-dist/**\/*.smoke.js. */
function smokeTests() {
	const found = [];
	const testDir = join(root, "test");
	if (existsSync(testDir)) {
		for (const name of readdirSync(testDir).sort()) {
			if (/^smoke.*\.mjs$/.test(name)) found.push(join("test", name));
		}
	}
	function walk(dir, rel) {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const childRel = `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(join(dir, entry.name), childRel);
			else if (entry.name.endsWith(".smoke.js")) found.push(childRel.slice(1));
		}
	}
	walk(join(root, ".test-dist"), "");
	return found.map(function prefix(path) {
		return path.startsWith("test/") ? path : join(".test-dist", path);
	});
}

/** Checks the npm package contents from `npm pack --dry-run --json`. */
function packCheck() {
	const result = exec(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"]);
	if (result.status !== 0) return result;
	let files;
	try {
		const parsed = JSON.parse(result.stdout);
		files = parsed[0].files.map(function pathOf(file) {
			return file.path;
		});
	} catch (error) {
		return { status: 1, output: `could not parse npm pack output: ${error}\n${result.output}` };
	}
	const problems = [];
	for (const required of [
		"dist/cli.js",
		"dist/index.js",
		"dist/index.d.ts",
		"dist/plugin.js",
		"dist/plugin.d.ts",
		"dist/automation/glasstab-browser.js",
		"dist/automation/glasstab-browser.d.ts",
		"skills/gtab/SKILL.md",
		"skills/page-plugin/SKILL.md",
		"LICENSE",
		"package.json",
	]) {
		if (!files.includes(required)) problems.push(`missing ${required}`);
	}
	for (const path of files) {
		if (/\.test\.|\.smoke\./.test(path)) problems.push(`test file ${path}`);
		if (/^(?:src|scripts|test|\.test-dist|vendor|node_modules)\//.test(path)) {
			problems.push(`unexpected ${path}`);
		}
		if (/(?:^|\/)\.env|\.tgz$|\.map$/.test(path)) problems.push(`unexpected ${path}`);
	}
	const summary = `${files.length} file(s): ${files.join(", ")}`;
	return problems.length > 0
		? { status: 1, output: `${problems.join("\n")}\n${summary}\n` }
		: { status: 0, output: `${summary}\n` };
}

function buildSteps() {
	const steps = [
		{ name: "lint", run: () => exec(npm, ["run", "lint"]) },
		{ name: "build", run: () => exec(npm, ["run", "build"]) },
		{ name: "typecheck", run: () => exec(npm, ["run", "typecheck"]) },
		{ name: "test", run: () => exec(npm, ["test"]) },
	];
	if (existsSync(join(root, KIT_CLI))) {
		steps.push({
			name: "cse-kit check",
			run: () => exec(process.execPath, [KIT_CLI, "check", "vendor/cse-kit"]),
		});
		for (const path of KIT_LINT_PATHS) {
			steps.push({
				name: `cse-kit lint ${path}`,
				run: () => exec(process.execPath, [KIT_CLI, "lint", path]),
			});
		}
	} else {
		steps.push({ name: "cse-kit", skip: `${KIT_CLI} not present` });
	}
	steps.push({
		name: "provenance",
		run: () =>
			exec(process.execPath, ["scripts/check-provenance.mjs", "--root", ".", "--self-test"]),
	});
	if (light) return steps;

	if (process.env.GLASSTAB_SKIP_SMOKE === "1") {
		steps.push({ name: "smoke", skip: "GLASSTAB_SKIP_SMOKE=1" });
	} else {
		const smoke = smokeTests();
		if (smoke.length === 0) steps.push({ name: "smoke", skip: "no smoke tests yet" });
		for (const file of smoke) {
			steps.push({ name: `smoke ${file}`, run: () => exec(process.execPath, [file]) });
		}
	}
	steps.push({ name: "npm pack --dry-run", run: packCheck });
	return steps;
}

function main() {
	const mode = light ? "light" : "full";
	process.stdout.write(`gate (${mode})\n`);
	const results = [];
	let failed = null;
	for (const step of buildSteps()) {
		if (step.skip) {
			results.push({ name: step.name, state: "skip", note: step.skip });
			process.stdout.write(`  skip  ${step.name} (${step.skip})\n`);
			continue;
		}
		const started = performance.now();
		const result = step.run();
		const seconds = ((performance.now() - started) / 1000).toFixed(1);
		if (result.status === SKIP_CODE) {
			const note = tail(result.output, 1) || "not available on this machine";
			results.push({ name: step.name, state: "skip", note });
			process.stdout.write(`  skip  ${step.name} (${note})\n`);
			continue;
		}
		const state = result.status === 0 ? "pass" : "FAIL";
		results.push({ name: step.name, state, seconds });
		process.stdout.write(`  ${state.padEnd(4)}  ${step.name} (${seconds}s)\n`);
		if (verbose && result.output) process.stdout.write(`${result.output.trimEnd()}\n`);
		if (result.status !== 0) {
			failed = { step, result };
			break;
		}
	}
	if (failed) {
		process.stderr.write(
			`\ngate (${mode}) FAILED at "${failed.step.name}" (exit ${failed.result.status}). Last ${TAIL_LINES} lines:\n`,
		);
		process.stderr.write(`${tail(failed.result.output, TAIL_LINES)}\n`);
		process.exit(1);
	}
	const passed = results.filter(function isPass(r) {
		return r.state === "pass";
	}).length;
	const skipped = results.length - passed;
	process.stdout.write(`gate (${mode}) passed: ${passed} step(s), ${skipped} skipped\n`);
}

main();
