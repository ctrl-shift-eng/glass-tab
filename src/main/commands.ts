// The `glasstab` commands: start, stop, restart, status, install-browser, upgrade-browser, mcp, upload and
// setup-claude. Each answers an exit code; what it says goes through `io`, so tests read it. `src/cli.ts` runs
// them for the process.

import { spawn } from "node:child_process";
import { VERSION } from "../index.js";
import { runBridge } from "./bridge.js";
import { installBrowser, upgradeBrowser } from "./browserInstall.js";
import { runDaemon } from "./daemon.js";
import {
	callTool,
	daemonCommand,
	ensureDaemon,
	getApi,
	healthyServer,
	runningEndpoint,
} from "./daemonClient.js";
import {
	type DaemonOptions,
	hasDaemonOptions,
	parseDaemonOptions,
	readDaemonArgs,
	splitFlags,
	UsageError,
} from "./options.js";
import { profileVersions } from "./profiles.js";
import { describeSetup, setupClaude } from "./setupClaude.js";
import type { Env } from "./state.js";
import { stopAll } from "./stop.js";
import { uploadFiles } from "./uploadCli.js";

export interface Io {
	stdout(text: string): void;
	stderr(text: string): void;
	env: Env;
}

/** The commands `runCommand` knows. */
export const COMMANDS = [
	"start",
	"stop",
	"restart",
	"status",
	"install-browser",
	"upgrade-browser",
	"mcp",
	"upload",
	"setup-claude",
] as const;
export type Command = (typeof COMMANDS)[number];

export function isCommand(value: unknown): value is Command {
	return (COMMANDS as ReadonlyArray<unknown>).includes(value);
}

/** A command's own flags, read off its arguments. */
export interface Flags {
	values: Map<string, Array<string>>;
	bare: Set<string>;
	positional: Array<string>;
}

/** Reads `args` with the flags a command takes; an unknown flag is a `UsageError`. Pure. */
export function readFlags(
	args: ReadonlyArray<string>,
	valued: ReadonlyArray<string>,
	bare: ReadonlyArray<string>,
): Flags {
	const out: Flags = { values: new Map(), bare: new Set(), positional: [] };
	const list = splitFlags(args);
	for (let i = 0; i < list.length; i++) {
		const arg = list[i] as string;
		if (valued.includes(arg)) {
			const value = list[i + 1];
			if (value === undefined || value === "") throw new UsageError(`${arg} needs a value`);
			out.values.set(arg, [...(out.values.get(arg) ?? []), value]);
			i++;
		} else if (bare.includes(arg)) out.bare.add(arg);
		else if (arg.startsWith("-") && arg !== "-") throw new UsageError(`unknown option ${arg}`);
		else out.positional.push(arg);
	}
	return out;
}

function last(flags: Flags, name: string): string | undefined {
	return flags.values.get(name)?.at(-1);
}

function homeOf(flags: Flags, env: Env): string {
	return parseDaemonOptions(
		flags.values.has("--home") ? ["--home", last(flags, "--home") as string] : [],
		env,
	).home;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Starts the daemon detached, or in this terminal with `--foreground`. */
async function start(options: DaemonOptions, io: Io): Promise<number> {
	const log = (line: string) => io.stderr(`${line}\n`);
	if (!options.foreground) {
		const { record, started } = await ensureDaemon(options, { log });
		io.stdout(
			started
				? `GlassTab ${VERSION} started (pid ${record.pid}) at http://127.0.0.1:${record.port}/mcp\n`
				: `GlassTab is already running (pid ${record.pid}) at http://127.0.0.1:${record.port}/mcp; \`glasstab restart\` applies new options\n`,
		);
		return 0;
	}
	// In the foreground the daemon is still a process of its own, with the daemon flag on its command line, so
	// `glasstab stop` and `glasstab mcp` recognize it; this one passes on signals and its exit code.
	let exitCode: Promise<number> = Promise.resolve(0);
	const { record, started } = await ensureDaemon(options, {
		log,
		spawn(daemon) {
			const { command, args } = daemonCommand(daemon);
			const child = spawn(command, args, {
				stdio: "inherit",
				env: { ...process.env, GLASSTAB_HOME: daemon.home },
			});
			exitCode = new Promise((done) => child.once("exit", (code) => done(code ?? 1)));
			for (const signal of ["SIGINT", "SIGTERM"] as const)
				process.on(signal, function pass() {
					child.kill(signal);
				});
			return child;
		},
	});
	if (!started) {
		io.stderr(`GlassTab is already running (pid ${record.pid}); stop it first\n`);
		return 1;
	}
	io.stderr(`GlassTab running in the foreground (pid ${record.pid}); Ctrl+C stops it\n`);
	return exitCode;
}

async function stop(args: ReadonlyArray<string>, io: Io): Promise<number> {
	const flags = readFlags(args, ["--home"], ["--close-browser"]);
	if (flags.positional.length > 0) throw new UsageError("stop takes no arguments");
	const result = await stopAll(homeOf(flags, io.env), {
		serverOnly: !flags.bare.has("--close-browser"),
		log: (line) => io.stderr(`${line}\n`),
	});
	return result.code;
}

async function restart(args: ReadonlyArray<string>, io: Io): Promise<number> {
	const home = parseDaemonOptions(args, io.env).home;
	const stopped = await stopAll(home, {
		serverOnly: true,
		log: (line) => io.stderr(`${line}\n`),
	});
	if (stopped.code !== 0) return stopped.code;
	const saved = readDaemonArgs(home) ?? [];
	const options = hasDaemonOptions(args)
		? parseDaemonOptions(args, io.env)
		: parseDaemonOptions([...saved, ...args], io.env);
	return start({ ...options, home }, io);
}

function openUrl(url: string): void {
	const opener = process.platform === "darwin" ? "open" : "xdg-open";
	const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
	child.on("error", () => {});
	child.unref();
}

async function status(args: ReadonlyArray<string>, io: Io): Promise<number> {
	const flags = readFlags(args, ["--home"], ["--json", "--open"]);
	const home = homeOf(flags, io.env);
	const record = await healthyServer(home);
	if (!record) {
		if (flags.bare.has("--json")) io.stdout(`${JSON.stringify({ running: false, home })}\n`);
		else io.stdout(`GlassTab is not running (home ${home}). Start it with \`glasstab start\`.\n`);
		return 3;
	}
	const endpoint = await runningEndpoint(home);
	const data = await getApi(endpoint, "/api/status");
	if (flags.bare.has("--json"))
		io.stdout(`${JSON.stringify({ running: true, ...data }, null, 1)}\n`);
	else io.stdout(describeStatus(data));
	if (flags.bare.has("--open")) openUrl(String(data.statusUrl));
	return 0;
}

/** The daemon's status in words. Pure. */
export function describeStatus(data: Record<string, unknown>): string {
	const chrome = (data.chrome ?? {}) as { path?: string; source?: string; headless?: boolean };
	const policy = (data.policy ?? {}) as {
		allowCookies?: boolean;
		allowLocalUploads?: boolean;
		uploadDirs?: Array<string>;
	};
	const profiles = Array.isArray(data.profiles)
		? (data.profiles as Array<{ id: string; state: string; tabs: number }>)
		: [];
	const plugins = Array.isArray(data.plugins) ? (data.plugins as Array<{ id: string }>) : [];
	const diagnostics = Array.isArray(data.diagnostics)
		? (data.diagnostics as Array<{ level: string; source: string; message: string }>)
		: [];
	const tabs = Array.isArray(data.tabs) ? data.tabs.length : 0;
	const lines = [
		`GlassTab ${String(data.version)} is running`,
		`  pid        ${String(data.pid)}`,
		`  MCP        http://127.0.0.1:${String(data.port)}/mcp`,
		`  status     ${String(data.statusUrl)}`,
		`  home       ${String(data.home)}`,
		`  Chrome     ${chrome.source ?? "?"} ${chrome.path ?? ""}${chrome.headless ? " (headless)" : ""}`,
		`  tabs       ${tabs}`,
		`  profiles   ${profiles.map((p) => `${p.id} (${p.state}, ${p.tabs} tabs)`).join(", ") || "none"}`,
		`  cookies    ${policy.allowCookies ? "allowed" : "blocked"}`,
		`  uploads    ${policy.allowLocalUploads ? "any local file" : policy.uploadDirs?.length ? `inside ${policy.uploadDirs.join(", ")}` : "staged and base64 only"}`,
		`  plugins    ${plugins.map((p) => p.id).join(", ") || "none"}`,
	];
	for (const d of diagnostics) lines.push(`  ${d.level.padEnd(9)}  ${d.source}: ${d.message}`);
	return `${lines.join("\n")}\n`;
}

async function install(args: ReadonlyArray<string>, io: Io, upgrade: boolean): Promise<number> {
	const flags = readFlags(args, ["--home"], upgrade ? [] : ["--force"]);
	const home = homeOf(flags, io.env);
	io.stderr(`${upgrade ? "Upgrading" : "Installing"} Chrome for Testing in ${home}\n`);
	const result = upgrade
		? await upgradeBrowser(home, { profileVersions: profileVersions(home) })
		: await installBrowser(home, { force: flags.bare.has("--force") });
	io.stdout(
		`Chrome for Testing ${result.version} (${result.platform}) ${result.downloaded ? "downloaded" : "already installed"} at ${result.path}\n`,
	);
	if (result.switched && result.previous) io.stdout(`  moved from ${result.previous}\n`);
	if (result.acceptedFrom.length > 0)
		io.stdout(`  profiles from ${result.acceptedFrom.join(", ")} may open with it\n`);
	if (upgrade && result.switched) io.stdout("  run `glasstab restart` to use it\n");
	return 0;
}

async function mcp(args: ReadonlyArray<string>, io: Io): Promise<number> {
	const options = parseDaemonOptions(args, io.env);
	await runBridge({ daemon: options, log: (line) => io.stderr(`${line}\n`) });
	return 0;
}

async function upload(args: ReadonlyArray<string>, io: Io): Promise<number> {
	const flags = readFlags(
		args,
		["--home", "--tab", "--selector", "--nth", "--ref", "--name"],
		["--json"],
	);
	const nth = last(flags, "--nth");
	if (nth !== undefined && !/^\d+$/.test(nth)) throw new UsageError("--nth must be 0 or more");
	const endpoint = await runningEndpoint(homeOf(flags, io.env));
	const tab = last(flags, "--tab");
	const selector = last(flags, "--selector");
	const ref = last(flags, "--ref");
	const name = last(flags, "--name");
	const result = await uploadFiles(
		endpoint,
		{
			files: flags.positional,
			...(name !== undefined ? { name } : {}),
			...(tab !== undefined ? { tab } : {}),
			...(selector !== undefined ? { selector } : {}),
			...(nth !== undefined ? { nth: Number(nth) } : {}),
			...(ref !== undefined ? { ref } : {}),
		},
		callTool,
	);
	io.stdout(`${JSON.stringify(result, null, 1)}\n`);
	if (!result.uploaded && !flags.bare.has("--json"))
		io.stderr(
			`Staged ${result.staged.length} file(s). Pass their fileIds to upload_browser_files, or run again with --tab and --selector.\n`,
		);
	return 0;
}

function setup(args: ReadonlyArray<string>, io: Io): number {
	const flags = readFlags(
		args,
		["--claude-config", "--skills-dir", "--bin", "--home"],
		["--dry-run", "--json"],
	);
	if (flags.positional.length > 0) throw new UsageError("setup-claude takes no arguments");
	const home = last(flags, "--home");
	const result = setupClaude({
		dryRun: flags.bare.has("--dry-run"),
		...(flags.values.has("--claude-config")
			? { claudeConfig: last(flags, "--claude-config") as string }
			: {}),
		...(flags.values.has("--skills-dir")
			? { skillsDir: last(flags, "--skills-dir") as string }
			: {}),
		...(flags.values.has("--bin") ? { bin: last(flags, "--bin") as string } : {}),
		...(home !== undefined ? { home: parseDaemonOptions(["--home", home], io.env).home } : {}),
	});
	io.stdout(
		flags.bare.has("--json")
			? `${JSON.stringify(result, null, 1)}\n`
			: `${describeSetup(result)}\n`,
	);
	return 0;
}

/** Runs one command. Answers its exit code: 2 for a command line that is not one. */
export async function runCommand(
	command: Command,
	args: ReadonlyArray<string>,
	io: Io,
): Promise<number> {
	try {
		switch (command) {
			case "start":
				return await start(parseDaemonOptions(args, io.env), io);
			case "stop":
				return await stop(args, io);
			case "restart":
				return await restart(args, io);
			case "status":
				return await status(args, io);
			case "install-browser":
				return await install(args, io, false);
			case "upgrade-browser":
				return await install(args, io, true);
			case "mcp":
				return await mcp(args, io);
			case "upload":
				return await upload(args, io);
			case "setup-claude":
				return setup(args, io);
		}
	} catch (error) {
		if (error instanceof UsageError) {
			io.stderr(`glasstab ${command}: ${error.message}. Run "glasstab --help".\n`);
			return 2;
		}
		io.stderr(`glasstab ${command}: ${errorText(error)}\n`);
		return 1;
	}
}

/** The daemon process's main (`glasstab --glasstab-daemon ...`). */
export async function runDaemonMain(args: ReadonlyArray<string>, io: Io): Promise<number> {
	try {
		return await runDaemon(parseDaemonOptions(args, io.env), {
			log: (line) => io.stderr(`${new Date().toISOString()} ${line}\n`),
		});
	} catch (error) {
		io.stderr(`glasstab: ${errorText(error)}\n`);
		return error instanceof UsageError ? 2 : 1;
	}
}
