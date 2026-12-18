// The daemon's options, from its command line and the environment: where its home is, which port and Chrome it
// uses, which extra plugin folders it loads, and what the person running it allowed (cookies, local uploads).
// `glasstab start`, `restart` and `mcp` take the same options and pass them on to the daemon they start, and the
// daemon keeps them in `<home>/daemon.json` so `glasstab restart` with no options starts it again the same way.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ControlPolicy, controlPolicy } from "../domain/browserAdvanced.js";
import { DEFAULT_PORT } from "./mcpServer.js";
import { type Env, stateDir } from "./state.js";

export interface DaemonOptions {
	/** The data folder: `--home`, else GLASSTAB_HOME, else `~/.glasstab`. */
	home: string;
	/** `--port`, else GLASSTAB_PORT, else 4317. 0: any free port. */
	port: number;
	/** `--chrome`, else GLASSTAB_CHROME (chrome.ts reads it), else a managed or found Chrome. */
	chrome?: string;
	/** `--plugins-dir`, repeatable: plugin folders beside `<home>/plugins`. */
	pluginsDirs: Array<string>;
	/** `--allow-cookies`, `--allow-local-uploads`, `--upload-dir` and their GLASSTAB_ variables. */
	policy: ControlPolicy;
	/** `--headless` or GLASSTAB_HEADLESS=1: Chrome with no window (tests, servers). */
	headless: boolean;
	/** `--foreground`: `glasstab start` runs the daemon in its own process instead of detached. */
	foreground: boolean;
}

/** A command line that is not one. */
export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

/** The flags that take a value. */
const VALUED = new Set(["--port", "--home", "--chrome", "--plugins-dir", "--upload-dir"]);
/** The flags that stand alone. */
const BARE = new Set(["--allow-cookies", "--allow-local-uploads", "--headless", "--foreground"]);

function on(value: string | undefined): boolean {
	return value !== undefined && /^(?:1|true|yes|on)$/i.test(value.trim());
}

function portOf(raw: string, from: string): number {
	const port = Number(raw);
	if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(port) || port < 0 || port > 65535)
		throw new UsageError(`${from} must be a port number from 0 to 65535 (0: any free port)`);
	return port;
}

/** Splits `--flag=value` into `--flag value`. Pure. */
export function splitFlags(args: ReadonlyArray<string>): Array<string> {
	const out: Array<string> = [];
	for (const arg of args) {
		const at = arg.indexOf("=");
		if (arg.startsWith("--") && at > 2) out.push(arg.slice(0, at), arg.slice(at + 1));
		else out.push(arg);
	}
	return out;
}

/** Whether the arguments name any daemon option. Pure. */
export function hasDaemonOptions(args: ReadonlyArray<string>): boolean {
	return splitFlags(args).some(function named(arg) {
		return (VALUED.has(arg) && arg !== "--home") || (BARE.has(arg) && arg !== "--foreground");
	});
}

/**
 * The daemon's options from its arguments and the environment. `rest` gets anything it does not know (another
 * command's own flags); without `rest`, an unknown argument is a `UsageError`.
 */
export function parseDaemonOptions(
	args: ReadonlyArray<string>,
	env: Env = process.env,
	rest?: Array<string>,
): DaemonOptions {
	const list = splitFlags(args);
	let home: string | undefined;
	let port = env.GLASSTAB_PORT?.trim() ? portOf(env.GLASSTAB_PORT, "GLASSTAB_PORT") : DEFAULT_PORT;
	let chrome: string | undefined;
	const pluginsDirs: Array<string> = [];
	const policyArgs: Array<string> = [];
	let headless = on(env.GLASSTAB_HEADLESS);
	let foreground = false;
	for (let i = 0; i < list.length; i++) {
		const arg = list[i] as string;
		if (VALUED.has(arg)) {
			const value = list[i + 1];
			if (value === undefined || value === "") throw new UsageError(`${arg} needs a value`);
			i++;
			if (arg === "--port") port = portOf(value, "--port");
			else if (arg === "--home") home = resolve(value);
			else if (arg === "--chrome") chrome = value;
			else if (arg === "--plugins-dir") pluginsDirs.push(resolve(value));
			else policyArgs.push(arg, resolve(value));
		} else if (arg === "--allow-cookies" || arg === "--allow-local-uploads") policyArgs.push(arg);
		else if (arg === "--headless") headless = true;
		else if (arg === "--foreground") foreground = true;
		else if (rest) rest.push(arg);
		else throw new UsageError(`unknown option ${arg}`);
	}
	const policy = controlPolicy(policyArgs, env);
	// GLASSTAB_UPLOAD_DIRS may name relative directories: resolve them here, as daemon.json keeps them for a
	// `glasstab restart` that may run from another working directory.
	policy.uploadDirs = [...new Set(policy.uploadDirs.map((dir) => resolve(dir)))];
	return {
		home: home ?? stateDir(env),
		port,
		...(chrome !== undefined ? { chrome } : {}),
		pluginsDirs,
		policy,
		headless,
		foreground,
	};
}

/** The daemon's options as its command line, `--home` included. `parseDaemonOptions` reads them back. Pure. */
export function daemonArgs(options: DaemonOptions): Array<string> {
	const out = ["--home", options.home, "--port", String(options.port)];
	if (options.chrome !== undefined) out.push("--chrome", options.chrome);
	for (const dir of options.pluginsDirs) out.push("--plugins-dir", dir);
	if (options.policy.allowCookies) out.push("--allow-cookies");
	if (options.policy.allowLocalUploads) out.push("--allow-local-uploads");
	for (const dir of options.policy.uploadDirs) out.push("--upload-dir", dir);
	if (options.headless) out.push("--headless");
	return out;
}

/** The options a daemon started with, kept for `glasstab restart`. */
export function optionsFile(home: string): string {
	return join(home, "daemon.json");
}

export function writeDaemonOptions(options: DaemonOptions): void {
	mkdirSync(options.home, { recursive: true, mode: 0o700 });
	const file = optionsFile(options.home);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ args: daemonArgs(options) }, null, 1)}\n`, {
		mode: 0o600,
	});
	renameSync(temp, file);
}

/** The arguments the last daemon on `home` started with, or null. */
export function readDaemonArgs(home: string): Array<string> | null {
	try {
		const raw = JSON.parse(readFileSync(optionsFile(home), "utf8")) as { args?: unknown };
		return Array.isArray(raw.args) && raw.args.every((a) => typeof a === "string")
			? (raw.args as Array<string>)
			: null;
	} catch {
		return null;
	}
}
