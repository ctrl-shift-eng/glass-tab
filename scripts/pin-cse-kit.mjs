#!/usr/bin/env node
// Pins a CSE Kit release tarball into vendor/cse-kit as a runtime subset.
// Zero dependencies, Node 22+.
//
// Usage: node scripts/pin-cse-kit.mjs <cse-kit-X.Y.Z.tgz> --sha256 <hex>
//
// The kit's own `pin` command copies the whole release. GlassTab is a public
// repository, so this script then drops the reference pages (examples/,
// guide/, standalone/) and removes them from cse-kit.lock.json.
// `cse-kit check vendor/cse-kit` still verifies every remaining file. The pin
// runs from a temporary directory with a bare tarball name, so no local path
// reaches the lock file.
//
// The tarball's SHA-256 is required and must match the published release.
// The script prints the SHA-256 of the new cse-kit.lock.json; add it to
// APPROVED_KIT_LOCKS in scripts/check-provenance.mjs in the same commit, or
// the provenance check rejects every kit binary.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = join(root, "vendor", "cse-kit");
const LOCK = "cse-kit.lock.json";
const OMITTED = ["examples", "guide", "standalone"];

function sha256(data) {
	return createHash("sha256").update(data).digest("hex");
}

function run(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, stdio: "inherit" });
	if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}

/** Removes the omitted directories and their lock entries; returns the file count. */
function prune() {
	const lockPath = join(target, LOCK);
	const lock = JSON.parse(readFileSync(lockPath, "utf8"));
	for (const name of OMITTED) rmSync(join(target, name), { recursive: true, force: true });
	const files = {};
	for (const [rel, meta] of Object.entries(lock.files)) {
		if (!OMITTED.includes(rel.split("/", 1)[0])) files[rel] = meta;
	}
	lock.files = files;
	lock.fileCount = Object.keys(files).length;
	lock.omitted = OMITTED.map((name) => `${name}/`);
	writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
	return lock.fileCount;
}

function main(argv) {
	const tgz = argv[0];
	const shaAt = argv.indexOf("--sha256");
	const expected = shaAt >= 0 ? argv[shaAt + 1] : undefined;
	if (!tgz || !expected || !/^[0-9a-fA-F]{64}$/.test(expected)) {
		process.stderr.write("usage: pin-cse-kit.mjs <cse-kit-X.Y.Z.tgz> --sha256 <64 hex digits>\n");
		return 2;
	}
	const data = readFileSync(tgz);
	const digest = sha256(data);
	if (digest !== expected.toLowerCase()) {
		process.stderr.write(`SHA-256 mismatch: ${digest}\n`);
		return 1;
	}
	const work = mkdtempSync(join(tmpdir(), "cse-kit-pin-"));
	try {
		const name = basename(tgz);
		copyFileSync(tgz, join(work, name));
		mkdirSync(join(work, "release"));
		run("tar", ["-xzf", name, "-C", "release"], work);
		const [folder] = readdirSync(join(work, "release"));
		if (!folder) throw new Error("the tarball is empty");
		rmSync(target, { recursive: true, force: true });
		run(
			process.execPath,
			[join("release", folder, "bin", "cse-kit.mjs"), "pin", target, "--from", name],
			work,
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	const count = prune();
	run(process.execPath, [join(target, "bin", "cse-kit.mjs"), "check", target], root);
	process.stdout.write(`Pinned ${count} runtime files; omitted ${OMITTED.join(", ")}.\n`);
	process.stdout.write(`Lock SHA-256: ${sha256(readFileSync(join(target, LOCK)))}\n`);
	process.stdout.write("Add this digest to APPROVED_KIT_LOCKS in scripts/check-provenance.mjs.\n");
	return 0;
}

process.exit(main(process.argv.slice(2)));
