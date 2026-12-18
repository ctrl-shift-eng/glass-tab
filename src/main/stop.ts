// `glasstab stop`: stops the daemon and every profile's Chrome. The running daemon (named in `<home>/server.json`,
// when that pid is a GlassTab daemon: serverFile.ts) is asked over its loopback port with the token (POST /stop);
// it saves the tab list, quits each Chrome and exits. Then a Chrome still left on any profile, with no daemon
// running or one the daemon did not hold, is attached to by its DevToolsActivePort and quit directly.
// `serverOnly` stops the daemon only and leaves every Chrome and its pages running (`glasstab restart` uses it).

import { attachChrome, browserPids, closeChrome, type RunningChrome } from "./chrome.js";
import { listProfiles, profileDir } from "./profiles.js";
import {
	answersAsServer,
	type LiveServer,
	liveServer,
	pidAlive,
	readToken,
	type StopDeps,
	stopServer,
} from "./serverFile.js";

export interface StopOptions {
	/** Stop the daemon only; leave every Chrome running. */
	serverOnly?: boolean;
	log?: (line: string) => void;
	/** For tests: how the daemon is found and stopped, and how Chrome is found and quit. */
	find?: (state: string) => Promise<LiveServer | null>;
	deps?: Partial<StopDeps>;
	pids?: (profile: string) => Array<number>;
	attach?: (profile: string) => Promise<RunningChrome | null>;
	close?: (chrome: RunningChrome, profile: string) => Promise<boolean>;
}

export interface StopResult {
	/** 0: everything asked for is stopped. */
	code: 0 | 1;
	daemonStopped: boolean;
	chromesQuit: Array<string>;
}

async function until(done: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await done()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return await done();
}

function defaultDeps(state: string, serverOnly: boolean, log: (line: string) => void): StopDeps {
	return {
		async post(port) {
			const token = readToken(state);
			if (!token) return null;
			const answer = await fetch(`http://127.0.0.1:${port}/stop${serverOnly ? "?chrome=0" : ""}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(30_000),
			}).catch(() => null);
			if (!answer) return null;
			const body = (await answer.json().catch(() => ({}))) as { pid?: unknown };
			return { ok: answer.ok, ...(typeof body.pid === "number" ? { pid: body.pid } : {}) };
		},
		kill(pid) {
			process.kill(pid, "SIGTERM");
		},
		alive: pidAlive,
		answers: answersAsServer,
		until,
		log,
	};
}

/** Stops the daemon, then (unless `serverOnly`) quits any Chrome left on a profile. */
export async function stopAll(state: string, options: StopOptions = {}): Promise<StopResult> {
	const log = options.log ?? console.error;
	const serverOnly = options.serverOnly ?? false;
	let code: 0 | 1 = 0;
	let daemonStopped = false;
	const running = await (options.find ?? ((s: string) => liveServer(s)))(state);
	if (running) {
		const deps = { ...defaultDeps(state, serverOnly, log), ...options.deps };
		daemonStopped = await stopServer(running, deps);
		if (!daemonStopped) return { code: 1, daemonStopped, chromesQuit: [] };
	} else log("no daemon running");
	const chromesQuit: Array<string> = [];
	if (serverOnly) return { code, daemonStopped, chromesQuit };
	const pids = options.pids ?? browserPids;
	const attach = options.attach ?? attachChrome;
	const close =
		options.close ??
		function quit(chrome: RunningChrome, profile: string) {
			return closeChrome(chrome.cdp, profile);
		};
	for (const { id } of listProfiles(state)) {
		const profile = profileDir(state, id);
		if (pids(profile).length === 0) continue;
		const chrome = await attach(profile);
		if (!chrome) {
			log(`a Chrome runs on ${profile} without a debugging port GlassTab can reach`);
			code = 1;
			continue;
		}
		if (await close(chrome, profile)) {
			log(`quit the Chrome on profile ${id}`);
			chromesQuit.push(id);
		} else {
			log(`Chrome on ${profile} did not quit`);
			code = 1;
		}
	}
	if (code === 0 && chromesQuit.length === 0) log("Chrome is not running");
	return { code, daemonStopped, chromesQuit };
}
