#!/usr/bin/env node
// Checks public source for private references, secrets, personal data and
// disallowed file types. It scans the worktree, the Git index and every
// reachable commit (metadata and tree blobs). Zero dependencies, Node 22+.
//
// Usage: node scripts/check-provenance.mjs [--root <dir>] [--no-history] [--self-test]
//
// Detection literals are assembled by concatenation so this file, its
// self-test fixtures and the docs never trigger the rules themselves.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Names skipped anywhere in the worktree walk.
const GENERATED_ANYWHERE = new Set([".git", "node_modules", ".DS_Store"]);
// Build output skipped at the repository root only; Git still scans
// anything committed under these names.
const GENERATED_AT_ROOT = new Set(["dist", ".test-dist", "coverage"]);

const COMMIT_EMAIL = /^(?:bryan@ctrlshift\.engineering|[\w.+-]+@users\.noreply\.github\.com)$/;

/** A case-insensitive pattern for a word, without regex modifier groups. */
function ci(word) {
	return [...word]
		.map(function letter(ch) {
			const lower = ch.toLowerCase();
			const upper = ch.toUpperCase();
			return lower === upper ? ch.replace(/[.\\]/g, "\\$&") : `[${lower}${upper}]`;
		})
		.join("");
}

const PRIVATE_NAMES = [
	"bm" + "ux",
	"tail" + "scale",
	"1pass" + "word",
	"dynasty" + "-nerds",
	"tripo" + "3d",
	"nyc" + "-art",
	"nyc" + "-music",
	"snap" + "grid",
	"bryan" + "arendt",
];

const STATES =
	"AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|" +
	"MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|" +
	"WV|WI|WY|DC";
const STREET_SUFFIXES = [
	"St",
	"Street",
	"Ave",
	"Avenue",
	"Rd",
	"Road",
	"Dr",
	"Drive",
	"Ln",
	"Lane",
	"Blvd",
	"Boulevard",
	"Ct",
	"Court",
	"Way",
	"Pl",
	"Place",
	"Cir",
	"Circle",
	"Pkwy",
	"Parkway",
	"Ter",
	"Terrace",
	"Trl",
	"Trail",
	"Hwy",
	"Highway",
];

// Each label maps to one or more patterns; any match reports the label.
const RULES = [
	["private reference", [new RegExp(PRIVATE_NAMES.join("|"), "i")]],
	[
		"internal reference",
		[
			new RegExp(
				String.raw`tail[0-9a-f]{6,}|\.ts\.net\b|(?:forge|pages)\.tail|op` +
					":" +
					String.raw`//|(?:/Users|/home)/[\w.-]+/`,
				"i",
			),
			// Lowercase fleet-style hostnames (letter, digits, letter), excluding
			// media formats and hardware buses. Case-sensitive on purpose.
			/(?<!\.)\b(?!(?:m4a|m4b|m4v|m3u|i2c|i2s)\b)[mai]\d+[a-z]\b/,
		],
	],
	["private key", [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i]],
	[
		"credential",
		[
			new RegExp(
				String.raw`\b(?:api[_-]?key|access[_-]?key|token|secret|password|passwd)["']?[ \t]*` +
					// Typed assignments, plain assignments or config values, excluding
					// quoted forward references in type annotations.
					String.raw`(?::[ \t]*[\w.]+[ \t]*=|=|:(?![ \t]*["'][a-z_][\w.]*["'][ \t]*\)[ \t]*(?:->|:)))[ \t]*` +
					// Quoted literals or long bare values with digits or punctuation.
					String.raw`(?:"[^"\r\n]+"|'[^'\r\n]+'|(?=[a-z_]*[\d!@#$%+=/-])[\w!@#$%+=/-]{8,})`,
				"i",
			),
			new RegExp(
				String.raw`\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[baprs]-|AKIA)[\w-]{12,}` +
					String.raw`|\bnpm_[A-Za-z0-9]{36}\b|\bAIza[\w-]{35}`,
				"i",
			),
			// A literal bearer value. Template placeholders such as ${token},
			// <token> or {{token}} are code, not secrets.
			/authorization:\s*bearer\s+(?!\$\{|<|\{\{)\S+/i,
			// Credentials embedded in a URL.
			/:\/\/[^/\s:@]+:[^/\s@]+@/,
		],
	],
	["ZIP code", [new RegExp(String.raw`\b(?:${STATES}),?[ \t]+\d{5}(?:-\d{4})?(?!\w|\.\d)`)]],
	[
		"street address",
		[
			new RegExp(
				String.raw`\b\d{1,6}[A-Za-z]?[ \t]+(?:[NSEWnsew]\.?[ \t]+)?` +
					String.raw`(?:(?:[A-Z][A-Za-z0-9'.-]*|\d+(?:${ci("st")}|${ci("nd")}|${ci("rd")}|${ci("th")}))[ \t]+){1,4}` +
					String.raw`(?:${STREET_SUFFIXES.map(ci).join("|")})\b\.?`,
			),
		],
	],
];

// Scan every ref except the docs-only ai-docs branch and local tool
// checkpoints. The --exclude options must come before --all.
const HISTORY_REFS = [
	"--exclude=refs/heads/ai-docs",
	"--exclude=refs/remotes/*/ai-docs",
	"--exclude=refs/t3/*",
	"--all",
];
const LFS_RULE = /(?:^|\s)(?:filter|diff|merge)=lfs(?:\s|$)/i;
const LFS_POINTER = "version https://git-lfs.github.com/spec/";
const EMOJI =
	/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{2B55}]|\u{FE0F}|\u{20E3}/u;
// npm lockfile integrity hashes are random base64; mask them so they never
// produce chance matches. Everything else in the lockfile is scanned.
const LOCK_INTEGRITY = /"integrity":\s*"sha(?:1|256|384|512)-[A-Za-z0-9+/=]+"/g;
const CREDENTIAL_FILES = new Set(["auth.json", "id_rsa", "id_ecdsa", "id_ed25519", ".netrc"]);

// Binary assets of the pinned CSE Kit pass only when the kit's own
// manifest.json and cse-kit.lock.json list the same SHA-256 for the exact
// bytes, the lock vouches for the manifest, the lock itself is an approved
// release lock (below), and the file starts with the signature of its
// format. Any other binary file is rejected.
const KIT_ROOT = ["vendor", "cse-kit"];
const KIT_MANIFEST = "vendor/cse-kit/manifest.json";
const KIT_LOCK = "vendor/cse-kit/cse-kit.lock.json";
const KIT_BINARIES = { fonts: [".woff2", ".otf"], png: [".png"], print: [".pdf"] };
const KIT_MAGIC = {
	".woff2": [Buffer.from("wOF2")],
	".otf": [Buffer.from("OTTO"), Buffer.from([0, 1, 0, 0])],
	".png": [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
	".pdf": [Buffer.from("%PDF-")],
};
// SHA-256 of every approved vendor/cse-kit/cse-kit.lock.json. The manifest
// and the lock sit beside the binaries they vouch for, so a commit could
// edit all three together; this set is the independent anchor. When a new
// kit release is pinned, add its lock digest here in the same commit and
// keep older digests for history.
export const APPROVED_KIT_LOCKS = new Set([
	// CSE Kit v1.0.1, runtime subset (examples/, guide/, standalone/ omitted).
	"3e1cdf6b214ef1e1f89509f8a92342dcbb3f3e80bd2f73219a299d3f6788c02b",
]);

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function sha256(data) {
	return createHash("sha256").update(data).digest("hex");
}

function extname(name) {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function matches(text) {
	const found = [];
	for (const [label, patterns] of RULES) {
		if (
			patterns.some(function hit(pattern) {
				return pattern.test(text);
			})
		) {
			found.push(label);
		}
	}
	return found;
}

function pathChecks(path) {
	const name = posix.basename(path);
	if (name.startsWith(".env") || CREDENTIAL_FILES.has(name)) return ["credential file"];
	if (/\.(?:pem|key|p12|pfx)$/i.test(name)) return ["credential file"];
	return matches(path);
}

/** The manifest key of an allowed kit binary path, or null. */
function kitAsset(path) {
	const parts = path.split("/");
	if (parts.length !== 4 || parts[0] !== KIT_ROOT[0] || parts[1] !== KIT_ROOT[1]) return null;
	const allowed = KIT_BINARIES[parts[2]];
	if (!Object.hasOwn(KIT_BINARIES, parts[2]) || !allowed.includes(extname(parts[3]))) return null;
	return `${parts[2]}/${parts[3]}`;
}

/** The path to SHA-256 map of a kit manifest or lock file. */
function jsonFiles(data) {
	if (!data) return new Map();
	let files;
	try {
		files = JSON.parse(UTF8.decode(data)).files;
	} catch {
		return new Map();
	}
	const out = new Map();
	if (files === null || typeof files !== "object" || Array.isArray(files)) return out;
	for (const [rel, meta] of Object.entries(files)) {
		if (meta !== null && typeof meta === "object" && typeof meta.sha256 === "string") {
			out.set(rel, meta.sha256);
		}
	}
	return out;
}

/** Binary kit hashes that the manifest and an approved lock both vouch for. */
export function kitHashes(manifest, lock, approvedLocks = APPROVED_KIT_LOCKS) {
	const result = new Map();
	if (!lock || !approvedLocks.has(sha256(lock))) return result;
	const locked = jsonFiles(lock);
	if (!manifest || locked.get("manifest.json") !== sha256(manifest)) return result;
	for (const [rel, digest] of jsonFiles(manifest)) {
		if (locked.get(rel) === digest && kitAsset(`${KIT_ROOT.join("/")}/${rel}`) === rel) {
			result.set(rel, digest);
		}
	}
	return result;
}

function verifiedKitBinary(path, data, kit) {
	const rel = kitAsset(path);
	if (rel === null || !kit.has(rel)) return false;
	const magic = KIT_MAGIC[extname(path)] ?? [];
	if (
		!magic.some(function starts(sig) {
			return data.subarray(0, sig.length).equals(sig);
		})
	) {
		return false;
	}
	return sha256(data) === kit.get(rel);
}

function contentChecks(path, data, kit) {
	if (kit && kit.size > 0 && verifiedKitBinary(path, data, kit)) return [];
	if (data.includes(0)) return ["binary content"];
	let text;
	try {
		text = UTF8.decode(data);
	} catch {
		return ["non-UTF-8 content"];
	}
	const name = posix.basename(path);
	const scanned =
		name === "package-lock.json" ? text.replace(LOCK_INTEGRITY, '"integrity": ""') : text;
	const findings = matches(scanned);
	if (name === ".gitattributes" && LFS_RULE.test(text)) findings.push("Git LFS rule");
	if (text.startsWith(LFS_POINTER)) findings.push("Git LFS pointer");
	if (/\.(?:md|markdown|mdx)$/i.test(name) && EMOJI.test(text)) findings.push("emoji in Markdown");
	return findings;
}

function readRegular(file) {
	try {
		const stat = lstatSync(file);
		return stat.isFile() ? readFileSync(file) : null;
	} catch {
		return null;
	}
}

function scanWorktree(root, approvedLocks) {
	const findings = [];
	const kit = kitHashes(
		readRegular(join(root, KIT_MANIFEST)),
		readRegular(join(root, KIT_LOCK)),
		approvedLocks,
	);
	let files = 0;
	function walk(dir) {
		const entries = readdirSync(dir, { withFileTypes: true }).sort(function byName(a, b) {
			return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
		});
		for (const entry of entries) {
			if (GENERATED_ANYWHERE.has(entry.name)) continue;
			if (dir === root && GENERATED_AT_ROOT.has(entry.name)) continue;
			const full = join(dir, entry.name);
			const path = relative(root, full).split(sep).join("/");
			const problems = pathChecks(path);
			if (entry.isSymbolicLink()) {
				problems.push("symbolic link");
			} else if (entry.isDirectory()) {
				if (problems.length === 0) walk(full);
			} else if (!entry.isFile()) {
				problems.push("non-regular file");
			} else if (problems.length === 0) {
				files += 1;
				problems.push(...contentChecks(path, readFileSync(full), kit));
			}
			for (const problem of problems) findings.push(`${path}: ${problem}`);
		}
	}
	walk(root);
	return { findings, files };
}

function git(root, args, input) {
	const result = spawnSync("git", ["--no-replace-objects", "-C", root, ...args], {
		input,
		maxBuffer: 1024 * 1024 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(`could not inspect Git ${args[0]}: ${String(result.stderr).trim()}`);
	}
	return result.stdout;
}

/** Reads many blobs in one `git cat-file --batch` call. */
function readBlobs(root, oids) {
	const unique = [...new Set(oids)];
	const blobs = new Map();
	if (unique.length === 0) return blobs;
	const out = git(root, ["cat-file", "--batch"], `${unique.join("\n")}\n`);
	let pos = 0;
	while (pos < out.length) {
		const eol = out.indexOf(10, pos);
		const header = out.subarray(pos, eol).toString("utf8").split(" ");
		const [oid, type, size] = header;
		if (type === "missing" || size === undefined || oid === undefined) {
			throw new Error(`missing Git object ${oid}`);
		}
		const start = eol + 1;
		const end = start + Number(size);
		blobs.set(oid, out.subarray(start, end));
		pos = end + 1;
	}
	return blobs;
}

export function commitChecks(metadata) {
	const [, authorEmail = "", , committerEmail = ""] = metadata.split("\n", 5);
	const problems = matches(metadata);
	if (!COMMIT_EMAIL.test(authorEmail)) problems.push("author email");
	if (!COMMIT_EMAIL.test(committerEmail)) problems.push("committer email");
	return problems;
}

function parseEntries(source, raw) {
	const rows = [];
	for (const entry of raw.toString("utf8").split("\0")) {
		if (!entry) continue;
		const tab = entry.indexOf("\t");
		const fields = entry.slice(0, tab).split(" ");
		// ls-files --stage: <mode> <oid> <stage>; ls-tree: <mode> <type> <oid>
		const oid = source === "index" ? fields[1] : fields[2];
		rows.push({ path: entry.slice(tab + 1), mode: fields[0], oid });
	}
	return rows;
}

function isRegularMode(mode) {
	return mode === "100644" || mode === "100755";
}

function scanGit(root, scanCommits, approvedLocks) {
	const findings = [];
	const seen = new Set();
	let commits = 0;

	function inspect(source, raw) {
		const rows = parseEntries(source, raw);
		// Kit binaries are verified against the manifest and lock of the same
		// tree: the index, or the commit being scanned.
		const anchors = new Map();
		for (const row of rows) {
			if ((row.path === KIT_MANIFEST || row.path === KIT_LOCK) && isRegularMode(row.mode)) {
				anchors.set(row.path, row.oid);
			}
		}
		const anchorBlobs = readBlobs(root, [...anchors.values()]);
		const kit = kitHashes(
			anchorBlobs.get(anchors.get(KIT_MANIFEST) ?? ""),
			anchorBlobs.get(anchors.get(KIT_LOCK) ?? ""),
			approvedLocks,
		);
		const kitKey = `${anchors.get(KIT_MANIFEST) ?? ""}:${anchors.get(KIT_LOCK) ?? ""}`;
		const pending = [];
		for (const row of rows) {
			// A kit binary passes or fails by the manifest and lock of its own
			// tree, so its cache key includes them.
			const key = `${row.path}\0${row.mode}\0${row.oid}\0${kitAsset(row.path) ? kitKey : ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const problems = pathChecks(row.path);
			if (!isRegularMode(row.mode)) problems.push("non-regular Git entry");
			if (problems.length === 0) pending.push(row);
			for (const problem of problems) findings.push(`${source} ${row.path}: ${problem}`);
		}
		const blobs = readBlobs(
			root,
			pending.map(function oidOf(row) {
				return row.oid;
			}),
		);
		for (const row of pending) {
			const data = blobs.get(row.oid) ?? Buffer.alloc(0);
			for (const problem of contentChecks(row.path, data, kit)) {
				findings.push(`${source} ${row.path}: ${problem}`);
			}
		}
	}

	inspect("index", git(root, ["ls-files", "--stage", "-z"]));
	const hasHead =
		spawnSync("git", ["-C", root, "rev-parse", "--verify", "-q", "HEAD"]).status === 0;
	const hasRefs = String(git(root, ["for-each-ref", "--count=1"])).trim() !== "";
	if (scanCommits && (hasHead || hasRefs)) {
		const log = git(root, [
			"log",
			...HISTORY_REFS,
			"-z",
			"--format=%H%n%an%n%ae%n%cn%n%ce%n%B",
		]).toString("utf8");
		for (const record of log.split("\0")) {
			if (!record) continue;
			const newline = record.indexOf("\n");
			const commit = record.slice(0, newline);
			const metadata = record.slice(newline + 1);
			commits += 1;
			for (const problem of commitChecks(metadata)) findings.push(`${commit}: ${problem}`);
			inspect(commit, git(root, ["ls-tree", "-rz", commit]));
		}
	}
	return { findings, commits };
}

/**
 * Returns violations plus counts. Plain directories receive a filesystem
 * scan only. approvedLocks is the set of trusted kit lock digests; the
 * self-test injects synthetic ones, the CLI uses the pinned release locks.
 */
export function scanRepository(
	root,
	{ scanCommits = true, approvedLocks = APPROVED_KIT_LOCKS } = {},
) {
	const directory = resolve(root);
	if (!lstatSync(directory).isDirectory()) throw new Error("expected a repository directory");
	const tree = scanWorktree(directory, approvedLocks);
	let commits = 0;
	const findings = [...tree.findings];
	if (existsSync(join(directory, ".git"))) {
		const history = scanGit(directory, scanCommits, approvedLocks);
		findings.push(...history.findings);
		commits = history.commits;
	}
	return { findings: findings.sort(), files: tree.files, commits };
}

function fail(message) {
	throw new Error(`self-test: ${message}`);
}

function selfTestCommitEmails() {
	const company = "bryan@ctrlshift" + ".engineering";
	const noreply = "798132+example@users.noreply" + ".github.com";
	const personal = "personal@example" + ".com";
	const cases = [
		[company, noreply, []],
		[personal, company, ["author email"]],
		[noreply, personal, ["committer email"]],
	];
	for (const [author, committer, expected] of cases) {
		const metadata = `Example\n${author}\nExample\n${committer}\nSynthetic commit`;
		const actual = commitChecks(metadata);
		if (JSON.stringify(actual) !== JSON.stringify(expected)) {
			fail(`commit email findings ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
		}
	}
	if (
		commitChecks(`Example\n${noreply}\nExample\n${noreply}\nfix: ${"nyc" + "-art"} sync`).length !==
		1
	) {
		fail("missed a private reference in a commit message");
	}
}

const CLEAN_TEXT = [
	"44100 Hz, 48000 Hz, 96000 Hz, a4 c3 e2",
	"OH 44100.5, m4a files, m4b books, m4v video, m3u playlist",
	"i2c bus, i2s audio, A7M chord, H264 video, P256 curve",
	'{"start_tick": 15360}',
	"start_tick = 12345",
	"The 3 lines drive the layout. Use 1 more way to run it.",
	"2 notes in place",
	"1 Main",
	"Street",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture text, not a template
	"const headers = { Authorization: `Bearer ${token}` };",
	'fetch(url, { headers: { authorization: "Bearer " + token } });',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture text, not a template
	"const header = `Authorization: Bearer ${token}`;",
	"Send Authorization: Bearer <token> with each request.",
	"function login(token: string, password: string): void {}",
	"interface Session { token: string; secret?: string; password: Array<string> }",
	"let token = createToken();",
	"token = await readToken(path);",
	"const token = req.headers.authorization?.slice(7);",
	"if (token === expected) return;",
	"const max_token = limit;",
	"token = None",
	'def f(token: "MyToken") -> None: ...',
	"See https://registry.npmjs.org/@types/node and git@github.com:example/repo.git",
	"Listen on http://127.0.0.1:8123/status with a 0600 token file.",
	"A Ctrl Shift Engineering product · https://ctrlshift.engineering",
	"task-runner-name-long, disk-usage-report-long",
].join("\n");

function forbiddenSamples() {
	return [
		...PRIVATE_NAMES.map(function sample(name) {
			return ["private reference", `see ${name.toUpperCase()} docs`];
		}),
		["internal reference", "tail" + "1a2b3c.example"],
		["internal reference", "https://forge" + ".tail" + "-example/x"],
		["internal reference", "host.example" + ".ts" + ".net"],
		["internal reference", "op" + ":" + "//Vault/Item/field"],
		["internal reference", "/Users" + "/demo-user/project"],
		["internal reference", "/home" + "/example.name/work"],
		...["4p", "5u", "1p", "1m", "5a"].map(function host(suffix) {
			return ["internal reference", `ssh m${suffix} uptime`];
		}),
		...["8o"].map(function host(suffix) {
			return ["internal reference", `ssh a${suffix} uptime`];
		}),
		...["9u", "7m", "7u"].map(function host(suffix) {
			return ["internal reference", `ssh i${suffix} uptime`];
		}),
		["private key", "-----BEGIN " + "OPENSSH PRIVATE KEY-----"],
		["credential", "api_" + 'key = "secretvalue123"'],
		["credential", "api_" + 'key: string = "synthetic1234"'],
		["credential", "tok" + "en = 'abc'"],
		["credential", "pass" + "word: hunter2hunter2"],
		["credential", "Authorization: " + "Bearer abc123def456"],
		["credential", "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0"],
		["credential", "s" + "k-" + "proj-A1b2C3d4E5f6G7h8"],
		["credential", "AK" + "IA" + "ABCDEFGHIJKLMNOP"],
		["credential", "np" + "m_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"],
		["credential", "AI" + "za" + "Sy0123456789abcdefghijABCDEFGHIJ_-x"],
		["credential", "xo" + "xb-" + "1234567890-abcdef"],
		["credential", "github" + "_pat_" + "11ABCDEFG0123456789"],
		["credential", "https://user" + ":hunter2@" + "example.com/x"],
		["street address", "12 " + "Example Road"],
		["street address", "123 " + "MAIN ST"],
		["street address", "9 " + "w. 3rd ave."],
		["ZIP code", "Columbus, OH " + "43215"],
		["ZIP code", "Columbus, OH " + "12345."],
		["emoji in Markdown", "\u{1F3B5} release notes"],
	];
}

function selfTestWorktree(root) {
	const sample = join(root, "sample.md");
	writeFileSync(join(root, ".gitignore"), "node_modules/\n.env*\n");
	writeFileSync(sample, CLEAN_TEXT);
	// A lockfile integrity hash may contain hostname-shaped runs by chance.
	const integrity = `"integrity": "sha512-ab+m${"4p"}/xyzABC=="`;
	writeFileSync(join(root, "package-lock.json"), `{\n  ${integrity}\n}\n`);
	let result = scanRepository(root);
	if (result.findings.length > 0) fail(`rejected clean text: ${result.findings.join("; ")}`);
	writeFileSync(join(root, "other.json"), `{\n  ${integrity}\n}\n`);
	if (!scanRepository(root).findings.includes("other.json: internal reference")) {
		fail("lockfile mask leaked to other files");
	}
	rmSync(join(root, "other.json"));

	for (const [label, text] of forbiddenSamples()) {
		writeFileSync(sample, text);
		if (!scanRepository(root).findings.includes(`sample.md: ${label}`)) {
			fail(`missed ${label} in ${JSON.stringify(text)}`);
		}
	}
	writeFileSync(sample, CLEAN_TEXT);

	const fileCases = [
		[".gitattributes", "*.png filter=" + "lfs diff=lfs merge=lfs -text\n", "Git LFS rule"],
		["pointer.png", `${LFS_POINTER}v1\noid sha256:abc\nsize 1\n`, "Git LFS pointer"],
		["blob.bin", Buffer.from([0x41, 0x00, 0x42]), "binary content"],
		["latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9]), "non-UTF-8 content"],
		[".env" + ".local", "EXAMPLE=1\n", "credential file"],
		["id_" + "ed25519", "synthetic\n", "credential file"],
		["readme.txt", "no emoji check outside Markdown \u{1F3B5}\n", null],
	];
	for (const [name, content, label] of fileCases) {
		writeFileSync(join(root, name), content);
		const findings = scanRepository(root).findings;
		if (label === null ? findings.length > 0 : !findings.includes(`${name}: ${label}`)) {
			fail(`file case ${name}: ${findings.join("; ") || "no findings"}`);
		}
		rmSync(join(root, name));
	}

	symlinkSync("sample.md", join(root, "link.md"));
	if (!scanRepository(root).findings.includes("link.md: symbolic link"))
		fail("missed symbolic link");
	rmSync(join(root, "link.md"));

	const fifo = join(root, "pipe");
	if (spawnSync("mkfifo", [fifo]).status === 0) {
		if (!scanRepository(root).findings.includes("pipe: non-regular file")) {
			fail("missed non-regular file");
		}
		rmSync(fifo);
	}

	// Generated output and dependencies are skipped.
	for (const dir of ["node_modules", "dist", ".test-dist"]) {
		mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, dir, "x.js"), `// ${"bm" + "ux"}\n`);
	}
	result = scanRepository(root);
	if (result.findings.length > 0) fail(`scanned generated output: ${result.findings.join("; ")}`);
	mkdirSync(join(root, "src", "dist"), { recursive: true });
	writeFileSync(join(root, "src", "dist", "x.js"), `// ${"bm" + "ux"}\n`);
	if (!scanRepository(root).findings.includes("src/dist/x.js: private reference")) {
		fail("skipped a nested dist directory");
	}
	rmSync(join(root, "src"), { recursive: true });
}

function selfTestKit(root) {
	const kitDir = join(root, ...KIT_ROOT);
	mkdirSync(join(kitDir, "png"), { recursive: true });
	const png = Buffer.concat([KIT_MAGIC[".png"][0], Buffer.from([0, 1, 2, 3, 0xff])]);
	const manifest = Buffer.from(
		JSON.stringify({ files: { "png/logo.png": { sha256: sha256(png) } } }),
	);
	const lock = Buffer.from(
		JSON.stringify({
			files: {
				"manifest.json": { sha256: sha256(manifest) },
				"png/logo.png": { sha256: sha256(png) },
			},
		}),
	);
	writeFileSync(join(kitDir, "png", "logo.png"), png);
	writeFileSync(join(kitDir, "manifest.json"), manifest);
	writeFileSync(join(kitDir, "cse-kit.lock.json"), lock);
	const approved = new Set([sha256(lock)]);
	const logo = "vendor/cse-kit/png/logo.png";

	if (scanRepository(root, { approvedLocks: approved }).findings.length > 0) {
		fail("rejected a verified kit binary");
	}
	if (
		!scanRepository(root, { approvedLocks: new Set() }).findings.includes(`${logo}: binary content`)
	) {
		fail("accepted a kit binary under an unapproved lock");
	}
	writeFileSync(join(kitDir, "png", "logo.png"), Buffer.concat([png, Buffer.from([0])]));
	if (
		!scanRepository(root, { approvedLocks: approved }).findings.includes(`${logo}: binary content`)
	) {
		fail("accepted a tampered kit binary");
	}
	writeFileSync(join(kitDir, "png", "logo.png"), png);
	mkdirSync(join(kitDir, "extra"), { recursive: true });
	writeFileSync(join(kitDir, "extra", "logo.png"), png);
	if (
		!scanRepository(root, { approvedLocks: approved }).findings.includes(
			"vendor/cse-kit/extra/logo.png: binary content",
		)
	) {
		fail("accepted a binary outside the kit asset folders");
	}
	rmSync(join(root, "vendor"), { recursive: true });
	return { png, manifest, lock, approved };
}

function selfTestGit(root) {
	const noreply = "798132+example@users.noreply" + ".github.com";
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Example",
		GIT_AUTHOR_EMAIL: noreply,
		GIT_COMMITTER_NAME: "Example",
		GIT_COMMITTER_EMAIL: noreply,
	};
	function run(args, extraEnv = {}) {
		const result = spawnSync("git", ["-C", root, ...args], { env: { ...env, ...extraEnv } });
		if (result.status !== 0) fail(`git ${args[0]} failed: ${String(result.stderr).trim()}`);
	}
	run(["init", "-q", "-b", "main"]);
	run(["config", "commit.gpgsign", "false"]);
	writeFileSync(join(root, "clean.md"), CLEAN_TEXT);
	run(["add", "-A"]);
	if (scanRepository(root).findings.length > 0) fail("rejected a clean Git index");
	run(["commit", "-q", "-m", "feat: synthetic clean commit"]);
	let result = scanRepository(root);
	if (result.findings.length > 0 || result.commits !== 1) {
		fail(`rejected a clean commit: ${result.findings.join("; ")}`);
	}

	// A secret staged in the index but deleted from the worktree is found.
	const leak = "leak.txt";
	writeFileSync(join(root, leak), `${"tail" + "scale"} note\n`);
	run(["add", leak]);
	rmSync(join(root, leak));
	if (!scanRepository(root).findings.includes(`index ${leak}: private reference`)) {
		fail("missed a private reference in the Git index");
	}

	// A secret removed in a later commit stays in history.
	run(["commit", "-q", "-m", "chore: add note"]);
	run(["rm", "-q", "--cached", leak]);
	run(["commit", "-q", "-m", "chore: remove note"]);
	result = scanRepository(root);
	if (
		!result.findings.some(function historical(finding) {
			return finding.endsWith(` ${leak}: private reference`) && !finding.startsWith("index ");
		})
	) {
		fail("missed a private reference in Git history");
	}
	if (scanRepository(root, { scanCommits: false }).findings.length > 0) {
		fail("--no-history still scanned commits");
	}

	// Commit metadata: a personal email and a private reference in a message.
	run(["commit", "-q", "--allow-empty", "-m", "chore: personal email"], {
		GIT_AUTHOR_EMAIL: "personal@example" + ".com",
	});
	run(["commit", "-q", "--allow-empty", "-m", `chore: sync ${"snap" + "grid"}`]);
	const findings = scanRepository(root).findings;
	for (const label of ["author email", "private reference"]) {
		if (
			!findings.some(function commitFinding(finding) {
				return /^[0-9a-f]{40}: /.test(finding) && finding.endsWith(`: ${label}`);
			})
		) {
			fail(`missed commit ${label}`);
		}
	}

	// A symbolic link committed to Git is a non-regular entry.
	symlinkSync("clean.md", join(root, "link.md"));
	run(["add", "link.md"]);
	if (!scanRepository(root).findings.includes("index link.md: non-regular Git entry")) {
		fail("missed a non-regular Git entry");
	}
}

function selfTestGitRefs(root) {
	const noreply = "798132+example@users.noreply" + ".github.com";
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Example",
		GIT_AUTHOR_EMAIL: noreply,
		GIT_COMMITTER_NAME: "Example",
		GIT_COMMITTER_EMAIL: noreply,
	};
	function run(args) {
		const result = spawnSync("git", ["-C", root, ...args], { env });
		if (result.status !== 0) fail(`git ${args[0]} failed: ${String(result.stderr).trim()}`);
	}
	function historyHits() {
		return scanRepository(root).findings.filter(function leak(finding) {
			return finding.endsWith(" side.md: private reference");
		});
	}
	run(["init", "-q", "-b", "main"]);
	run(["config", "commit.gpgsign", "false"]);
	writeFileSync(join(root, "clean.md"), CLEAN_TEXT);
	run(["add", "-A"]);
	run(["commit", "-q", "-m", "feat: synthetic clean commit"]);
	// A leak on a branch other than HEAD is still in reachable history.
	run(["switch", "-q", "-c", "side"]);
	writeFileSync(join(root, "side.md"), `${"dynasty" + "-nerds"}\n`);
	run(["add", "side.md"]);
	run(["commit", "-q", "-m", "chore: side note"]);
	run(["switch", "-q", "main"]);
	if (historyHits().length === 0) fail("missed a leak on a non-HEAD branch");
	// The docs-only ai-docs branch is excluded from the history scan.
	run(["branch", "-q", "-m", "side", "ai-docs"]);
	const left = scanRepository(root).findings;
	if (left.length > 0) fail(`scanned the ai-docs branch: ${left.join("; ")}`);
}

function selfTestGitKit(root, kit) {
	const kitDir = join(root, ...KIT_ROOT);
	mkdirSync(join(kitDir, "png"), { recursive: true });
	writeFileSync(join(kitDir, "png", "logo.png"), kit.png);
	writeFileSync(join(kitDir, "manifest.json"), kit.manifest);
	writeFileSync(join(kitDir, "cse-kit.lock.json"), kit.lock);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	for (const args of [
		["init", "-q", "-b", "main"],
		["add", "-A"],
	]) {
		if (spawnSync("git", ["-C", root, ...args], { env }).status !== 0) fail("git setup failed");
	}
	if (scanRepository(root, { approvedLocks: kit.approved }).findings.length > 0) {
		fail("rejected a verified kit binary in the Git index");
	}
	if (
		!scanRepository(root, { approvedLocks: new Set() }).findings.includes(
			"index vendor/cse-kit/png/logo.png: binary content",
		)
	) {
		fail("accepted an unapproved kit binary in the Git index");
	}
}

export function runSelfTest() {
	selfTestCommitEmails();
	const dirs = [];
	function scratch() {
		const dir = mkdtempSync(join(tmpdir(), "glasstab-provenance-"));
		dirs.push(dir);
		return dir;
	}
	try {
		selfTestWorktree(scratch());
		const kit = selfTestKit(scratch());
		selfTestGit(scratch());
		selfTestGitRefs(scratch());
		selfTestGitKit(scratch(), kit);
	} finally {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	}
}

function parseArgs(argv) {
	const options = { root: ".", history: true, selfTest: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--root") {
			const value = argv[i + 1];
			if (value === undefined) throw new Error("--root needs a directory");
			options.root = value;
			i += 1;
		} else if (arg === "--no-history") {
			options.history = false;
		} else if (arg === "--self-test") {
			options.selfTest = true;
		} else if (arg === "-h" || arg === "--help") {
			process.stdout.write(
				"Usage: node scripts/check-provenance.mjs [--root <dir>] [--no-history] [--self-test]\n",
			);
			process.exit(0);
		} else {
			throw new Error(`unknown argument ${arg}`);
		}
	}
	return options;
}

function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`check-provenance: ${error.message}\n`);
		process.exit(2);
	}
	try {
		if (options.selfTest) {
			runSelfTest();
			process.stdout.write("provenance self-test: passed\n");
		}
		const result = scanRepository(options.root, { scanCommits: options.history });
		if (result.findings.length > 0) {
			process.stderr.write(`provenance: ${result.findings.length} finding(s)\n`);
			for (const finding of result.findings) process.stderr.write(`  ${finding}\n`);
			process.exit(1);
		}
		const history = options.history ? `${result.commits} commit(s)` : "history skipped";
		process.stdout.write(
			`provenance: clean (${result.files} worktree file(s), index, ${history})\n`,
		);
	} catch (error) {
		process.stderr.write(`check-provenance: ${error.message}\n`);
		process.exit(2);
	}
}

function isEntryPoint() {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint()) {
	main();
}
