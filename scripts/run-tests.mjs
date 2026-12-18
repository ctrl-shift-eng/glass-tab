#!/usr/bin/env node
// Runs the compiled tests in .test-dist/ with node:test. Only tests whose
// source still exists in src/ (or automation/) run, so a stale compiled file
// never runs.
// Explicit discovery works on every Node 22+ release without glob support.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = join(root, ".test-dist");
const srcDir = join(root, "src");

function findTests(dir) {
	const found = [];
	if (!existsSync(dir)) return found;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...findTests(full));
		else if (entry.isFile() && entry.name.endsWith(".test.js")) found.push(full);
	}
	return found;
}

const tests = findTests(outDir)
	.filter(function hasSource(file) {
		const rel = relative(outDir, file).replace(/\.js$/, ".ts");
		if (rel.startsWith("automation/")) return existsSync(join(root, rel));
		return existsSync(join(srcDir, rel));
	})
	.sort();

if (tests.length === 0) {
	console.error("run-tests: no compiled tests found in .test-dist/");
	process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...tests], { stdio: "inherit", cwd: root });
process.exit(result.status ?? 1);
