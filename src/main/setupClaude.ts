// `glasstab setup-claude`: registers GlassTab with Claude Code and installs its skills.
//
// - The `gtab` MCP server goes in Claude Code's user config (`~/.claude.json`, `mcpServers.gtab`): a stdio server
//   that runs `glasstab mcp`. Every other key in the file is kept as it is; the file is written only when the
//   entry changes, through a temporary file, keeping its mode.
// - The bundled skills `gtab` and `page-plugin` are copied into `~/.claude/skills/`, file by file, each written
//   only when it differs.
//
// `--dry-run` reports the same plan and writes nothing.

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** The MCP server's name in Claude Code: the trigger agents use. */
export const SERVER_NAME = "gtab";
/** The skills the package bundles. */
export const SKILLS = ["gtab", "page-plugin"] as const;

export interface SetupOptions {
	/** Claude Code's config file. Default `~/.claude.json`. */
	claudeConfig?: string;
	/** Where skills go. Default `~/.claude/skills`. */
	skillsDir?: string;
	/** The command that runs the CLI. Default `glasstab`. */
	bin?: string;
	/** A GlassTab home to pass to the server (GLASSTAB_HOME), when not the default. */
	home?: string;
	dryRun?: boolean;
	/** The package's skills folder. Default: the one beside dist/. */
	bundled?: string;
}

export interface SetupChange {
	path: string;
	/** `created`, `updated` or `unchanged` (with `--dry-run`: what would happen). */
	action: "created" | "updated" | "unchanged";
}

export interface SetupResult {
	dryRun: boolean;
	config: SetupChange;
	server: Record<string, unknown>;
	skills: Array<SetupChange>;
}

/** The package's bundled skills folder. */
export function bundledSkills(): string {
	return fileURLToPath(new URL("../../skills/", import.meta.url));
}

/** The `mcpServers.gtab` entry. Pure. */
export function serverEntry(bin: string, home?: string): Record<string, unknown> {
	return {
		type: "stdio",
		command: bin,
		args: ["mcp"],
		env: home ? { GLASSTAB_HOME: home } : {},
	};
}

function readConfig(file: string): Record<string, unknown> {
	if (!existsSync(file)) return {};
	const text = readFileSync(file, "utf8");
	if (!text.trim()) return {};
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error(`${file} is not a JSON object; fix or move it, then run setup-claude again`);
	return parsed as Record<string, unknown>;
}

function writeAtomic(file: string, text: string | Uint8Array, mode: number): void {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, text, { mode });
	renameSync(temp, file);
}

function filesUnder(dir: string): Array<string> {
	const out: Array<string> = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...filesUnder(path));
		else if (entry.isFile()) out.push(path);
	}
	return out.sort();
}

/** Registers the MCP server and installs the skills. */
export function setupClaude(options: SetupOptions = {}): SetupResult {
	const dryRun = options.dryRun ?? false;
	const configFile = options.claudeConfig ?? join(homedir(), ".claude.json");
	const skillsDir = options.skillsDir ?? join(homedir(), ".claude", "skills");
	const bundled = options.bundled ?? bundledSkills();
	const server = serverEntry(options.bin ?? "glasstab", options.home);

	const config = readConfig(configFile);
	const servers =
		typeof config.mcpServers === "object" &&
		config.mcpServers !== null &&
		!Array.isArray(config.mcpServers)
			? (config.mcpServers as Record<string, unknown>)
			: {};
	const before = servers[SERVER_NAME];
	let configAction: SetupChange["action"] = "unchanged";
	if (JSON.stringify(before) !== JSON.stringify(server)) {
		configAction = existsSync(configFile) ? "updated" : "created";
		if (!dryRun) {
			const mode = existsSync(configFile) ? statSync(configFile).mode & 0o777 : 0o600;
			const next = { ...config, mcpServers: { ...servers, [SERVER_NAME]: server } };
			writeAtomic(configFile, `${JSON.stringify(next, null, 2)}\n`, mode);
		}
	}

	const skills: Array<SetupChange> = [];
	for (const skill of SKILLS) {
		const from = join(bundled, skill);
		if (!existsSync(join(from, "SKILL.md")))
			throw new Error(`the bundled skill ${skill} is missing`);
		for (const source of filesUnder(from)) {
			const target = join(skillsDir, skill, relative(from, source));
			const bytes = readFileSync(source);
			let action: SetupChange["action"] = "created";
			if (existsSync(target)) action = readFileSync(target).equals(bytes) ? "unchanged" : "updated";
			if (action !== "unchanged" && !dryRun) writeAtomic(target, bytes, 0o644);
			skills.push({ path: target, action });
		}
	}
	return { dryRun, config: { path: configFile, action: configAction }, server, skills };
}

/** The result in words, one line per change. Pure. */
export function describeSetup(result: SetupResult): string {
	const verb = result.dryRun ? "would be " : "";
	const lines = [
		result.dryRun ? "setup-claude (dry run: nothing written)" : "setup-claude",
		`  MCP server ${SERVER_NAME} in ${result.config.path}: ${verb}${result.config.action}`,
		`    ${JSON.stringify(result.server)}`,
		...result.skills.map((s) => `  skill file ${s.path}: ${verb}${s.action}`),
	];
	if (!result.dryRun)
		lines.push("", "Start a new Claude Code session; the gtab tools start GlassTab on first use.");
	return lines.join("\n");
}
