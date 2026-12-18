// The daemon's files in the data folder:
//
// - `<home>/token`: the bearer token every client sends. Made once with mode 0600 (created exclusively), never
//   printed. A token file another user owns is refused; one readable by others is tightened back to 0600.
// - `<home>/server.json`: the running daemon's pid and port, written atomically. A pid outlives its process across
//   a reboot and may name another program by then, so the file is trusted only when that pid's command line is a
//   GlassTab daemon's (it carries `DAEMON_FLAG`).
// - `<home>/server.lock`: the exclusive startup lock, so two `glasstab mcp` bridges that start at once start one
//   daemon. Taken with `O_CREAT | O_EXCL` (`open(..., "wx")`); a lock whose holder died is recovered, under a
//   second short-lived break lock so two recoverers never both take it.

import { spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { tokenFile } from "./state.js";

/** The argument every daemon process carries, so its command line can be recognized. */
export const DAEMON_FLAG = "--glasstab-daemon";

/** The `WWW-Authenticate` realm the daemon answers an unauthenticated request with. */
export const REALM = "glasstab";

// Token --------------------------------------------------------------------------------------------------------

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

export class TokenError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TokenError";
	}
}

function checkTokenFile(file: string): void {
	const info = statSync(file);
	if (!info.isFile()) throw new TokenError(`${file} is not a file`);
	if (typeof process.getuid === "function" && info.uid !== process.getuid())
		throw new TokenError(`${file} belongs to another user; remove it and start again`);
	if ((info.mode & 0o077) !== 0) chmodSync(file, 0o600);
}

/** The token in the file, or null when there is none. Throws for a file that is not a token. */
export function readToken(state: string): string | null {
	const file = tokenFile(state);
	let text: string;
	try {
		text = readFileSync(file, "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	checkTokenFile(file);
	if (!TOKEN.test(text))
		throw new TokenError(`${file} holds no valid token; remove it and start again`);
	return text;
}

/** The daemon's token: the one in `<home>/token`, or a new one written there first with mode 0600. */
export function ensureToken(state: string): string {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const existing = readToken(state);
	if (existing) return existing;
	const token = randomBytes(32).toString("base64url");
	const file = tokenFile(state);
	try {
		const fd = openSync(file, "wx", 0o600);
		try {
			writeSync(fd, `${token}\n`);
		} finally {
			closeSync(fd);
		}
		chmodSync(file, 0o600);
		return token;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const raced = readToken(state);
		if (!raced) throw new TokenError(`${file} appeared empty`);
		return raced;
	}
}

/** Whether `given` is the token, compared in constant time. */
export function tokenMatches(expected: string, given: string | null | undefined): boolean {
	if (typeof given !== "string") return false;
	const a = Buffer.from(expected);
	const b = Buffer.from(given);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The token from an `Authorization: Bearer <token>` header value, or null. Pure. */
export function bearerOf(header: string | null | undefined): string | null {
	const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
	return match?.[1] ?? null;
}

// server.json --------------------------------------------------------------------------------------------------

export interface ServerRecord {
	pid: number;
	port: number;
	startedAt?: string;
	version?: string;
}

export function serverFile(state: string): string {
	return join(state, "server.json");
}

/** Whether a command line is a GlassTab daemon's. Pure. */
export function isServerCommand(args: string): boolean {
	return args.trim().split(/\s+/).includes(DAEMON_FLAG);
}

/** A process's command line, or null when there is no such process. */
export function commandOf(pid: number): string | null {
	const answer = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" });
	const text = (answer.stdout ?? "").trim();
	return answer.status === 0 && text ? text : null;
}

/** Whether a process with that pid is alive (or exists but belongs to another user). */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** What the file says, when it is well formed. Pure. */
export function parseServer(text: string): ServerRecord | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null) return null;
	const { pid, port, startedAt, version } = raw as Record<string, unknown>;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
	if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
	return {
		pid,
		port,
		...(typeof startedAt === "string" ? { startedAt } : {}),
		...(typeof version === "string" ? { version } : {}),
	};
}

export function readServer(state: string): ServerRecord | null {
	try {
		return parseServer(readFileSync(serverFile(state), "utf8"));
	} catch {
		return null;
	}
}

/** Writes server.json atomically, owner only. */
export function writeServer(state: string, record: ServerRecord): void {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const file = serverFile(state);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(record, null, 1)}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** Removes server.json when it still names `pid` (a newer daemon's file is left alone). */
export function removeServer(state: string, pid: number = process.pid): boolean {
	const record = readServer(state);
	if (record?.pid !== pid) return false;
	rmSync(serverFile(state), { force: true });
	return true;
}

/** The daemon the file names, if that pid is alive, is a GlassTab daemon, and is not this process. */
export function runningServer(
	state: string,
	command: (pid: number) => string | null = commandOf,
): ServerRecord | null {
	const record = readServer(state);
	if (!record || record.pid === process.pid) return null;
	const args = command(record.pid);
	return args !== null && isServerCommand(args) ? record : null;
}

/** Whether a GlassTab daemon answers on the loopback port: its MCP endpoint refuses with its own realm. */
export async function answersAsServer(port: number): Promise<boolean> {
	try {
		const answer = await fetch(`http://127.0.0.1:${port}/mcp`, {
			method: "POST",
			signal: AbortSignal.timeout(2000),
		});
		return (answer.headers.get("www-authenticate") ?? "").includes(`realm="${REALM}"`);
	} catch {
		return false;
	}
}

/** A daemon found by `liveServer`. `byPort`: found only because its port answers; its pid is not trusted. */
export type LiveServer = ServerRecord & { byPort?: true };

/**
 * The daemon the file names, as `runningServer` finds it, or else when its pid is alive and its port answers as a
 * GlassTab daemon. Found that way it is `byPort`: the port proves a daemon is there, not that the pid is it, so
 * such a pid is never signalled.
 */
export async function liveServer(
	state: string,
	command: (pid: number) => string | null = commandOf,
	answers: (port: number) => Promise<boolean> = answersAsServer,
): Promise<LiveServer | null> {
	const found = runningServer(state, command);
	if (found) return found;
	const record = readServer(state);
	if (!record || record.pid === process.pid || command(record.pid) === null) return null;
	return (await answers(record.port)) ? { ...record, byPort: true } : null;
}

/** What `stopServer` needs of this machine: the daemon's POST /stop, signals, and a wait. */
export interface StopDeps {
	/** POST /stop with the token. Null: no answer. Else whether it took it, and the pid it says it is. */
	post(port: number): Promise<{ ok: boolean; pid?: number } | null>;
	kill(pid: number): void;
	alive(pid: number): boolean;
	/** Whether the port still answers as a daemon. */
	answers(port: number): Promise<boolean>;
	until(done: () => Promise<boolean> | boolean, ms: number): Promise<boolean>;
	log(line: string): void;
}

/**
 * Asks `running` to stop and waits for it to be gone. A pid trusted by its command line is sent SIGTERM when the
 * stop is not taken; one found only by its port is never signalled. True: stopped.
 */
export async function stopServer(running: LiveServer, deps: StopDeps): Promise<boolean> {
	const answer = await deps.post(running.port);
	if (!answer?.ok) {
		if (running.byPort) {
			deps.log(
				`refused: the daemon on port ${running.port} did not take the stop, and pid ${running.pid} is not known to be it; not signalling it`,
			);
			return false;
		}
		deps.log(`the daemon (pid ${running.pid}) did not take the stop; sending it SIGTERM`);
		deps.kill(running.pid);
	}
	let pid: number | null = running.byPort ? null : running.pid;
	if (typeof answer?.pid === "number") pid = answer.pid;
	const what = pid === null ? `port ${running.port}` : `pid ${pid}`;
	const gone =
		pid === null
			? await deps.until(async () => !(await deps.answers(running.port)), 30_000)
			: await deps.until(() => !deps.alive(pid), 30_000);
	if (!gone) {
		deps.log(`the daemon (${what}) is still running`);
		return false;
	}
	deps.log(`stopped the daemon (${what})`);
	return true;
}

// The startup lock ---------------------------------------------------------------------------------------------

export function lockFile(state: string): string {
	return join(state, "server.lock");
}

interface LockRecord {
	pid: number;
	at: number;
}

function parseLock(text: string): LockRecord | null {
	try {
		const raw = JSON.parse(text) as { pid?: unknown; at?: unknown };
		return typeof raw.pid === "number" &&
			Number.isInteger(raw.pid) &&
			raw.pid > 0 &&
			typeof raw.at === "number"
			? { pid: raw.pid, at: raw.at }
			: null;
	} catch {
		return null;
	}
}

export interface LockOptions {
	/** Whether a pid is alive. */
	alive?: (pid: number) => boolean;
	now?: () => number;
	/** A lock older than this is stale even if its pid is alive (pid reuse). Default 2 minutes. */
	staleMs?: number;
	/** The pid written into the lock. Default this process. */
	pid?: number;
}

export interface StartupLock {
	file: string;
	/** Removes the lock when it is still this holder's. */
	release(): void;
}

/** Creates `file` exclusively with `content`; false when it exists. */
function createExclusive(file: string, content: string): boolean {
	let fd: number;
	try {
		fd = openSync(file, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	try {
		writeSync(fd, content);
	} finally {
		closeSync(fd);
	}
	return true;
}

function readLock(file: string): { record: LockRecord | null; mtimeMs: number } | null {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return null;
	}
	try {
		const mtimeMs = fstatSync(fd).mtimeMs;
		const text = readFileSync(fd, "utf8");
		return { record: parseLock(text), mtimeMs };
	} finally {
		closeSync(fd);
	}
}

/**
 * Takes the exclusive startup lock, or answers null when a live holder has it. A lock whose holder is dead, or one
 * older than `staleMs`, or one that does not parse and is older than a few seconds, is recovered.
 */
export function acquireStartupLock(state: string, options: LockOptions = {}): StartupLock | null {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const file = lockFile(state);
	const now = options.now ?? Date.now;
	const alive = options.alive ?? pidAlive;
	const staleMs = options.staleMs ?? 120_000;
	const pid = options.pid ?? process.pid;
	const content = `${JSON.stringify({ pid, at: now() })}\n`;
	function lock(): StartupLock {
		return {
			file,
			release() {
				const held = readLock(file);
				if (held?.record?.pid === pid) rmSync(file, { force: true });
			},
		};
	}
	for (let attempt = 0; attempt < 3; attempt++) {
		if (createExclusive(file, content)) return lock();
		const held = readLock(file);
		if (!held) continue;
		const age = now() - (held.record?.at ?? held.mtimeMs);
		const stale = held.record
			? !alive(held.record.pid) || age > staleMs
			: now() - held.mtimeMs > 5000;
		if (!stale) return null;
		if (!breakStale(file, held.record, now)) return null;
	}
	return null;
}

/**
 * Removes a stale lock under the break lock `<lock>.break`, after reading it again: a lock taken meanwhile by a
 * live holder is never removed. False when another process is breaking it now.
 */
function breakStale(file: string, seen: LockRecord | null, now: () => number): boolean {
	const breaker = `${file}.break`;
	if (!createExclusive(breaker, `${process.pid}\n`)) {
		// A break lock left by a recoverer that died: remove it and let the next attempt try.
		try {
			if (now() - statSync(breaker).mtimeMs > 10_000) rmSync(breaker, { force: true });
		} catch {}
		return false;
	}
	try {
		const again = readLock(file);
		const same =
			again !== null &&
			(again.record === null
				? seen === null
				: seen !== null && again.record.pid === seen.pid && again.record.at === seen.at);
		if (same) rmSync(file, { force: true });
		return true;
	} finally {
		rmSync(breaker, { force: true });
	}
}

export interface WaitOptions extends LockOptions {
	timeoutMs?: number;
	pollMs?: number;
}

/** Waits for the startup lock: answers it once taken, or null after `timeoutMs`. */
export async function waitForStartupLock(
	state: string,
	options: WaitOptions = {},
): Promise<StartupLock | null> {
	const end = Date.now() + (options.timeoutMs ?? 30_000);
	for (;;) {
		const lock = acquireStartupLock(state, options);
		if (lock || Date.now() >= end) return lock;
		await new Promise((done) => setTimeout(done, options.pollMs ?? 100));
	}
}

/** Waits until server.json names a running daemon; null after `timeoutMs`. */
export async function waitForServer(
	state: string,
	options: { timeoutMs?: number; pollMs?: number; command?: (pid: number) => string | null } = {},
): Promise<ServerRecord | null> {
	const end = Date.now() + (options.timeoutMs ?? 30_000);
	for (;;) {
		const found = runningServer(state, options.command);
		if (found || Date.now() >= end) return found;
		await new Promise((done) => setTimeout(done, options.pollMs ?? 100));
	}
}
