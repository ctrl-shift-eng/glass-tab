// What the CLI does with a daemon: finds the one running on a home (server.json, checked by its command line and
// its /health), starts one detached when there is none, under the exclusive startup lock so two `glasstab mcp`
// bridges that start at once start one daemon, and calls its MCP tools over 127.0.0.1 with the token.

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DaemonOptions, daemonArgs } from "./options.js";
import {
	DAEMON_FLAG,
	readToken,
	runningServer,
	type ServerRecord,
	waitForStartupLock,
} from "./serverFile.js";

/** How long a daemon may take to answer once started: a first start may download Chrome for Testing. */
export const START_MS = 10 * 60 * 1000;

/** The daemon could not be found, started or reached. */
export class DaemonError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DaemonError";
	}
}

export interface Health {
	ok: boolean;
	name: string;
	version: string;
	serverId: string;
	pid: number;
	port: number;
}

/** The daemon's /health on its port, or null when nothing GlassTab answers there. */
export async function health(port: number, timeoutMs = 2000): Promise<Health | null> {
	try {
		const answer = await fetch(`http://127.0.0.1:${port}/health`, {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!answer.ok) return null;
		const body = (await answer.json()) as Partial<Health>;
		return body.ok === true && body.name === "glasstab" && typeof body.pid === "number"
			? (body as Health)
			: null;
	} catch {
		return null;
	}
}

/** The daemon on `home` that server.json names, when it is a GlassTab daemon and answers as that pid. */
export async function healthyServer(home: string): Promise<ServerRecord | null> {
	const record = runningServer(home);
	if (!record) return null;
	const said = await health(record.port);
	return said?.pid === record.pid ? record : null;
}

/** The daemon's log file, where a detached daemon's output goes. */
export function daemonLog(home: string): string {
	return join(home, "logs", "daemon.log");
}

/** The built CLI that runs the daemon (`dist/cli.js`). */
export function cliPath(): string {
	return fileURLToPath(new URL("../cli.js", import.meta.url));
}

/** The daemon's command line: node, the CLI, the daemon flag and its options. */
export function daemonCommand(options: DaemonOptions): { command: string; args: Array<string> } {
	return {
		command: process.execPath,
		args: [cliPath(), DAEMON_FLAG, ...daemonArgs(options)],
	};
}

function tail(file: string, lines = 20): string {
	try {
		return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
	} catch {
		return "";
	}
}

/** Starts a detached daemon, its output appended to the daemon log. */
export function spawnDaemon(options: DaemonOptions): ChildProcess {
	const file = daemonLog(options.home);
	mkdirSync(join(options.home, "logs"), { recursive: true, mode: 0o700 });
	const fd = openSync(file, "a", 0o600);
	try {
		const { command, args } = daemonCommand(options);
		const child = spawn(command, args, {
			detached: true,
			stdio: ["ignore", fd, fd],
			env: { ...process.env, GLASSTAB_HOME: options.home },
		});
		child.unref();
		return child;
	} finally {
		closeSync(fd);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

/** Waits for the daemon `child` to answer, or to exit (an error with its log's tail). */
async function waitReady(
	options: DaemonOptions,
	child: ChildProcess,
	timeoutMs: number,
): Promise<ServerRecord> {
	let exited: number | null = null;
	child.once("exit", function gone(code) {
		exited = code ?? 1;
	});
	const end = Date.now() + timeoutMs;
	for (;;) {
		const found = await healthyServer(options.home);
		if (found) return found;
		if (exited !== null) {
			const said = tail(daemonLog(options.home));
			throw new DaemonError(
				`the GlassTab daemon exited (${exited}) before it was ready${said ? `:\n${said}` : ""}`,
			);
		}
		if (Date.now() > end)
			throw new DaemonError(
				`the GlassTab daemon did not answer within ${Math.round(timeoutMs / 1000)} s; see ${daemonLog(options.home)}`,
			);
		await sleep(150);
	}
}

export interface EnsureResult {
	record: ServerRecord;
	/** This call started it. */
	started: boolean;
}

export interface EnsureOptions {
	timeoutMs?: number;
	log?: (line: string) => void;
	/** Starts the daemon (tests give their own). Default: `spawnDaemon`. */
	spawn?: (options: DaemonOptions) => ChildProcess;
}

/**
 * The daemon on `options.home`: the one running, or a new detached one. Starting is serialized by the exclusive
 * startup lock (serverFile.ts): whoever takes it looks once more and starts a daemon only when there is still none;
 * the others wait for the lock, then find that daemon.
 */
export async function ensureDaemon(
	options: DaemonOptions,
	ensure: EnsureOptions = {},
): Promise<EnsureResult> {
	const running = await healthyServer(options.home);
	if (running) return { record: running, started: false };
	const timeoutMs = ensure.timeoutMs ?? START_MS;
	const lock = await waitForStartupLock(options.home, {
		timeoutMs,
		staleMs: timeoutMs,
		pollMs: 100,
	});
	if (!lock)
		throw new DaemonError(
			`could not take the startup lock in ${options.home}; another start is taking too long`,
		);
	try {
		const again = await healthyServer(options.home);
		if (again) return { record: again, started: false };
		ensure.log?.(`glasstab: starting the daemon on ${options.home}`);
		const child = (ensure.spawn ?? spawnDaemon)(options);
		const record = await waitReady(options, child, timeoutMs);
		return { record, started: true };
	} finally {
		lock.release();
	}
}

/** Where a running daemon answers MCP, and its token. */
export interface Endpoint {
	url: string;
	token: string;
	port: number;
	pid: number;
}

/** The endpoint of a running daemon's record, with the home's token. */
export function endpointOf(home: string, record: ServerRecord): Endpoint {
	const token = readToken(home);
	if (!token) throw new DaemonError(`no token in ${home}; start GlassTab with \`glasstab start\``);
	return {
		url: `http://127.0.0.1:${record.port}/mcp`,
		token,
		port: record.port,
		pid: record.pid,
	};
}

/** The endpoint of the daemon running on `home`, or a DaemonError saying how to start one. */
export async function runningEndpoint(home: string): Promise<Endpoint> {
	const record = await healthyServer(home);
	if (!record)
		throw new DaemonError(`GlassTab is not running on ${home}: start it with \`glasstab start\``);
	return endpointOf(home, record);
}

interface RpcAnswer {
	error?: { message?: string };
	result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
}

/** The JSON-RPC message in a response body: JSON, or the first answer of an event stream. */
export function parseRpcBody(contentType: string, body: string): unknown {
	if (!contentType.includes("text/event-stream")) return JSON.parse(body);
	for (const event of body.split(/\r?\n\r?\n/)) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (data) return JSON.parse(data);
	}
	throw new DaemonError("the event stream held no answer");
}

let nextId = 0;

/** Calls one MCP tool on the daemon and answers its JSON result. Throws with the tool's own words. */
export async function callTool(
	endpoint: Endpoint,
	name: string,
	args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
	let response: Response;
	try {
		response = await fetch(endpoint.url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${endpoint.token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: ++nextId,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
	} catch (error) {
		throw new DaemonError(
			`GlassTab did not answer at ${endpoint.url}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (response.status === 401) throw new DaemonError("GlassTab refused the token");
	const answer = parseRpcBody(
		response.headers.get("content-type") ?? "",
		await response.text(),
	) as RpcAnswer;
	if (answer.error) throw new DaemonError(`${name}: ${answer.error.message ?? "failed"}`);
	const text = answer.result?.content?.find((c) => c.type === "text")?.text ?? "null";
	if (answer.result?.isError) throw new DaemonError(`${name}: ${text}`);
	const value: unknown = JSON.parse(text);
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: { value };
}

/** GET a JSON API route of the daemon with the token. */
export async function getApi(endpoint: Endpoint, path: string): Promise<Record<string, unknown>> {
	const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, {
		headers: { authorization: `Bearer ${endpoint.token}` },
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new DaemonError(`${path}: HTTP ${response.status}`);
	return (await response.json()) as Record<string, unknown>;
}
