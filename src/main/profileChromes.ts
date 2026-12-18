// One Chrome per profile, each on its own user-data folder with its own debugging port. `default` is started (or
// attached to) when the daemon boots; it has a relaunch (relaunch.ts), and when that gives up, `fatal` is called.
// An extra profile starts when first needed (`ensure`, the `start_profile` tool), or at boot only when a Chrome
// still runs on it from before. It can be stopped on its own (`stop`), and is stopped once idle for `idleMs`
// (30 minutes by default; `stopIdle`, run by `startIdleTimer`). Its Chrome going away (quit by hand, a crash)
// leaves it stopped, not started again. Each stop says why (`stopReason`).
//
// Every Chrome is started detached: a daemon that stops lets go of every Chrome, and the next one attaches to
// them. `release(true)` (`glasstab stop`) quits them all.

import { BrowserError, errorText } from "../domain/browser.js";
import { browserPids, closeChrome, type RunningChrome } from "./chrome.js";
import { DEFAULT_PROFILE, hasProfile, profileDir, readProfiles } from "./profiles.js";
import { Relauncher, type RelaunchOptions } from "./relaunch.js";

export type ProfileState = "stopped" | "starting" | "running" | "error";

/** Why a profile is stopped: asked (`manual`), idle (`stopIdle`), or its Chrome went away (`exited`). */
export type StopReason = "manual" | "idle" | "exited";

/** An extra profile unused this long, with nothing in use on its tabs, is stopped (`stopIdle`). */
export const PROFILE_IDLE_MS = 30 * 60 * 1000;

/** How often `startIdleTimer` looks for idle profiles. */
export const IDLE_CHECK_MS = 60 * 1000;

export interface ProfileStatus {
	id: string;
	state: ProfileState;
	/** Why it is in `error`. */
	error?: string;
	/** Its Chrome's debugging port on 127.0.0.1, while it runs. */
	port: number | null;
	/** Why it is stopped, while it is. */
	stopReason?: StopReason;
	/** When it was last used (ms since the epoch). */
	usedAt?: number;
}

export interface ProfileChromesOptions {
	state: string;
	/** Starts the Chrome on a profile folder, or attaches to the one running there (chrome.ts `startChrome`). */
	start: (id: string, dir: string) => Promise<RunningChrome>;
	/**
	 * A profile's Chrome is up (started, attached to, or started again): take its tabs. Throws when they could not
	 * be taken; the start then counts as failed.
	 */
	connect: (id: string, chrome: RunningChrome) => Promise<void>;
	/** The default profile's relaunch gave up. */
	fatal: (why: string) => void;
	log: (line: string) => void;
	/** Quits a Chrome and waits for it to be gone (chrome.ts `closeChrome`). */
	close?: (chrome: RunningChrome, dir: string) => Promise<boolean>;
	/** Whether a Chrome runs on a profile folder (chrome.ts `browserPids`). */
	running?: (dir: string) => boolean;
	/** How long an extra profile goes unused before `stopIdle` stops it. Default `PROFILE_IDLE_MS`. */
	idleMs?: number;
	now?: () => number;
	/** The default profile's relaunch tuning, for tests. */
	relaunch?: Pick<
		RelaunchOptions,
		"limit" | "windowMs" | "tries" | "firstDelayMs" | "retryMs" | "now" | "sleep"
	>;
	/** How long `settle` waits for a start in flight. Default 15 s. */
	settleMs?: number;
}

interface Entry {
	id: string;
	dir: string;
	state: ProfileState;
	error?: string;
	chrome: RunningChrome | null;
	relauncher: Relauncher | null;
	/** A start asked for (`ensure`, boot), until it is up or failed. */
	pending: Promise<RunningChrome> | null;
	/** The `generation` `pending` was begun in: one from before the latest stop or release is late. */
	pendingGeneration: number;
	/** A stop in flight: its Chrome going away is not a crash. */
	stopping: Promise<void> | null;
	/** Counts stops and releases: a start begun before the latest one is late, and its Chrome is not taken. */
	generation: number;
	/** What a late start's Chrome gets: quit (`stop`, `release(true)`), or let go of (`release(false)`). */
	late: "quit" | "let-go";
	/** When it was last used. */
	usedAt: number;
	/** Why it was stopped last; cleared when it starts. */
	stopReason: StopReason | null;
}

/** What `explainStoppedTab` reads: a tab's profile (null: none known), and the profile's state and stop reason. */
export interface StoppedTabLook {
	profileOf(tabId: string): string | null;
	state(profile: string): ProfileState;
	reason(profile: string): StopReason | null;
}

/**
 * A browser error on a tab of a stopped extra profile (`detached`, or `tab-not-found` for one still waiting after a
 * restart), saying how to bring it back. Any other error as it is. Pure.
 */
export function explainStoppedTab(tabId: string, error: unknown, look: StoppedTabLook): unknown {
	if (
		!(error instanceof BrowserError) ||
		(error.code !== "detached" && error.code !== "tab-not-found")
	)
		return error;
	const profile = look.profileOf(tabId);
	if (profile === null || profile === DEFAULT_PROFILE) return error;
	const state = look.state(profile);
	if (state !== "stopped" && state !== "error") return error;
	const reason = look.reason(profile);
	let said = "stopped";
	if (state === "error") said = "in error";
	else if (reason && reason !== "manual") said = `stopped (${reason})`;
	return new BrowserError(
		error.code,
		`tab ${tabId}'s profile ${profile} is ${said}; start_profile ${profile} to reopen its tabs`,
	);
}

export class ProfileChromes {
	private readonly entries = new Map<string, Entry>();
	private readonly listeners = new Set<(status: ProfileStatus) => void>();
	private halted = false;
	private readonly now: () => number;
	private readonly idleMs: number;

	constructor(private readonly options: ProfileChromesOptions) {
		this.now = options.now ?? Date.now;
		this.idleMs = options.idleMs ?? PROFILE_IDLE_MS;
	}

	/**
	 * Starts the default profile's Chrome (throws when it cannot), then attaches to each extra profile whose Chrome
	 * still runs from before. An extra one that fails goes to `error`.
	 */
	async boot(): Promise<void> {
		await this.ensure(DEFAULT_PROFILE);
		const running =
			this.options.running ??
			function anyPids(dir: string) {
				return browserPids(dir).length > 0;
			};
		const extras = readProfiles(this.options.state).filter((p) =>
			running(profileDir(this.options.state, p.id)),
		);
		await Promise.all(extras.map((p) => this.ensure(p.id).catch(() => {})));
	}

	/**
	 * The profile's Chrome, started (or attached to) when it is not running. A profile in `error` is tried again.
	 * Throws `profile-not-found` for an unknown id, and when the Chrome could not be started.
	 */
	async ensure(id: string): Promise<RunningChrome> {
		if (this.halted) throw new BrowserError("failed", "the daemon is stopping");
		if (!hasProfile(this.options.state, id))
			throw new BrowserError("profile-not-found", `no profile ${id}`);
		const entry = this.entry(id);
		// A stop in flight, or a start it gave up waiting for, finishes first; then this start is a new one.
		for (;;) {
			if (entry.stopping) await entry.stopping;
			else if (entry.pending && entry.pendingGeneration !== entry.generation)
				await entry.pending.catch(() => {});
			else break;
		}
		if (this.halted) throw new BrowserError("failed", "the daemon is stopping");
		if (entry.chrome) {
			entry.usedAt = this.now();
			return entry.chrome;
		}
		if (entry.pending) return entry.pending;
		const relaunch = entry.relauncher?.running;
		if (relaunch) {
			await relaunch;
			if (entry.chrome) return entry.chrome;
			throw new BrowserError("detached", `Chrome for profile ${id} is not running`);
		}
		if (id === DEFAULT_PROFILE && entry.state === "error")
			throw new BrowserError("detached", `Chrome is not running (${entry.error ?? "it gave up"})`);
		entry.relauncher?.stop();
		// Only the default profile is started again when its Chrome goes away.
		entry.relauncher = id === DEFAULT_PROFILE ? this.relauncher(entry) : null;
		const generation = entry.generation;
		const pending = this.take(entry).finally(() => {
			if (entry.pending === pending) entry.pending = null;
		});
		entry.pending = pending;
		entry.pendingGeneration = generation;
		this.set(entry, "starting");
		try {
			return await pending;
		} catch (error) {
			// Stopped or released while it started: that left the profile as it should be.
			if (entry.generation !== generation) throw error;
			entry.relauncher?.stop();
			entry.relauncher = null;
			const chrome = entry.chrome as RunningChrome | null;
			entry.chrome = null;
			chrome?.cdp.close();
			this.set(entry, "error", errorText(error));
			throw error;
		}
	}

	/** `ensure`, under the name the tools use. */
	start(id: string): Promise<RunningChrome> {
		return this.ensure(id);
	}

	/**
	 * Quits an extra profile's Chrome. A start in flight finishes first, 15 s at most; one that finishes later has its
	 * Chrome quit, its tabs not taken. True when no Chrome is left on it. The default profile stops only with the
	 * daemon (`release`).
	 */
	async stop(id: string, reason: Exclude<StopReason, "exited"> = "manual"): Promise<boolean> {
		if (id === DEFAULT_PROFILE)
			throw new BrowserError(
				"invalid",
				`the ${DEFAULT_PROFILE} profile stops only with the daemon (glasstab stop)`,
			);
		const entry = this.entries.get(id);
		if (!entry) return true;
		return this.stopEntry(entry, reason);
	}

	/**
	 * `stop`. `still`: asked again once a start in flight has settled, just before the Chrome is quit; false leaves
	 * the profile as it is (an idle stop of a profile used meanwhile).
	 */
	private async stopEntry(
		entry: Entry,
		reason: Exclude<StopReason, "exited">,
		still?: () => boolean,
	): Promise<boolean> {
		if (entry.stopping) {
			await entry.stopping;
			if (still || entry.state === "stopped") return entry.chrome === null;
			return this.stopEntry(entry, reason);
		}
		let closed = true;
		entry.stopping = (async () => {
			entry.relauncher?.stop();
			await this.settleEntry(entry);
			if (still && !still()) {
				closed = entry.chrome === null;
				return;
			}
			entry.generation++;
			entry.late = "quit";
			const chrome = entry.chrome;
			entry.chrome = null;
			entry.relauncher = null;
			entry.stopReason = reason;
			this.set(entry, "stopped");
			if (chrome) {
				closed = await this.close(chrome, entry.dir);
				if (!closed) this.options.log(`profile ${entry.id}: Chrome did not quit in time`);
			}
		})().finally(() => {
			entry.stopping = null;
		});
		await entry.stopping;
		return closed;
	}

	/** Every profile's state: `default` first, then the registry's, then any no longer in it whose Chrome is held. */
	status(): Array<ProfileStatus> {
		const ids = [DEFAULT_PROFILE, ...readProfiles(this.options.state).map((p) => p.id)];
		for (const [id, entry] of this.entries) if (!ids.includes(id) && entry.chrome) ids.push(id);
		return ids.map((id) => this.statusOf(id));
	}

	statusOf(id: string): ProfileStatus {
		const entry = this.entries.get(id);
		if (!entry) return { id, state: "stopped", port: null };
		return {
			id,
			state: entry.state,
			...(entry.state === "error" && entry.error ? { error: entry.error } : {}),
			port: entry.chrome?.port ?? null,
			...(entry.state === "stopped" && entry.stopReason ? { stopReason: entry.stopReason } : {}),
			usedAt: entry.usedAt,
		};
	}

	/** A stopped profile was deleted: its state goes with it. */
	forget(id: string): void {
		const entry = this.entries.get(id);
		if (entry?.state === "stopped" && !entry.stopping && !entry.pending) this.entries.delete(id);
	}

	/** A stop is under way. */
	stopping(id: string): boolean {
		return (this.entries.get(id)?.stopping ?? null) !== null;
	}

	/** Why the profile is stopped, while it is; null when it runs or was never started. */
	stopReason(id: string): StopReason | null {
		const entry = this.entries.get(id);
		return entry?.state === "stopped" ? entry.stopReason : null;
	}

	/** The profile was used now: a tab of it opened or closed, a browser call on one. */
	touch(id: string): void {
		const entry = this.entries.get(id);
		if (entry) entry.usedAt = this.now();
	}

	/**
	 * Stops each extra profile that runs and has gone unused for `idleMs`. One that `inUse` says has something on
	 * its tabs (a run, a recording, a download) counts as used now. The default profile is never stopped. Answers
	 * the ids stopped.
	 */
	async stopIdle(inUse: (id: string) => boolean = () => false): Promise<Array<string>> {
		if (this.halted) return [];
		const idle = (entry: Entry): boolean => {
			if (entry.id === DEFAULT_PROFILE || entry.state !== "running") return false;
			if (!inUse(entry.id)) return this.now() - entry.usedAt >= this.idleMs;
			entry.usedAt = this.now();
			return false;
		};
		const stopped: Array<string> = [];
		await Promise.all(
			[...this.entries.values()]
				.filter((entry) => !entry.stopping && idle(entry))
				.map(async (entry) => {
					// Asked again just before its Chrome is quit: a use meanwhile keeps it.
					const still = (): boolean => {
						if (!idle(entry)) return false;
						const minutes = Math.round((this.now() - entry.usedAt) / 60_000);
						this.options.log(
							`glasstab: profile ${entry.id}: unused ${minutes} min; stopping its Chrome (its tabs are kept for its next start)`,
						);
						return true;
					};
					await this.stopEntry(entry, "idle", still);
					if (entry.state === "stopped" && entry.stopReason === "idle") stopped.push(entry.id);
				}),
		);
		return stopped;
	}

	/**
	 * Runs `stopIdle` every `everyMs` (default one minute) until the answer is called. The timer never keeps the
	 * process alive.
	 */
	startIdleTimer(
		inUse: (id: string) => boolean = () => false,
		everyMs: number = IDLE_CHECK_MS,
	): () => void {
		let busy = false;
		const timer = setInterval(() => {
			if (busy) return;
			busy = true;
			this.stopIdle(inUse)
				.catch((error: unknown) => this.options.log(`profiles: idle check: ${errorText(error)}`))
				.finally(() => {
					busy = false;
				});
		}, everyMs);
		timer.unref?.();
		return function stopTimer() {
			clearInterval(timer);
		};
	}

	/** The profile's Chrome while it runs. */
	chrome(id: string): RunningChrome | null {
		return this.entries.get(id)?.chrome ?? null;
	}

	/** Told each time a profile's state changes. */
	onChange(listener: (status: ProfileStatus) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * The daemon is stopping: nothing more is started, and starts in flight (relaunches included) finish first,
	 * 15 s at most each, so their Chrome is the one quit or let go of.
	 */
	async settle(): Promise<void> {
		this.halted = true;
		for (const entry of this.entries.values()) entry.relauncher?.stop();
		await Promise.all([...this.entries.values()].map((entry) => this.settleEntry(entry)));
	}

	/**
	 * Lets go of every Chrome (`quit` false: they keep running, detached) or quits them (`quit` true). Call after
	 * `settle`. Answers the ids of Chromes that did not quit in time.
	 */
	async release(quit: boolean): Promise<Array<string>> {
		this.halted = true;
		const left: Array<string> = [];
		await Promise.all(
			[...this.entries.values()].map(async (entry) => {
				entry.generation++;
				entry.late = quit ? "quit" : "let-go";
				entry.relauncher?.stop();
				const chrome = entry.chrome;
				entry.chrome = null;
				if (!chrome) return;
				if (!quit) {
					chrome.cdp.close();
					return;
				}
				if (!(await this.close(chrome, entry.dir))) left.push(entry.id);
			}),
		);
		return left;
	}

	private entry(id: string): Entry {
		let entry = this.entries.get(id);
		if (!entry) {
			entry = {
				id,
				dir: profileDir(this.options.state, id),
				state: "stopped",
				chrome: null,
				relauncher: null,
				pending: null,
				pendingGeneration: 0,
				stopping: null,
				generation: 0,
				late: "quit",
				usedAt: this.now(),
				stopReason: null,
			};
			this.entries.set(id, entry);
		}
		return entry;
	}

	private async settleEntry(entry: Entry): Promise<void> {
		const inFlight: Array<Promise<unknown>> = [];
		if (entry.pending) inFlight.push(entry.pending);
		const relaunch = entry.relauncher?.running;
		if (relaunch) inFlight.push(relaunch);
		if (inFlight.length === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled(inFlight),
			new Promise<void>((done) => {
				timer = setTimeout(done, this.options.settleMs ?? 15_000);
			}),
		]);
		clearTimeout(timer);
	}

	private close(chrome: RunningChrome, dir: string): Promise<boolean> {
		if (this.options.close) return this.options.close(chrome, dir);
		return closeChrome(chrome.cdp, dir);
	}

	/**
	 * Starts or attaches the profile's Chrome and takes its tabs. Stopped or released while the Chrome started: the
	 * Chrome is quit or let go of (`late`), its tabs are not taken, and it throws.
	 */
	private async take(entry: Entry): Promise<RunningChrome> {
		const generation = entry.generation;
		const late = () =>
			new BrowserError("failed", `profile ${entry.id} was stopped while its Chrome started`);
		const running = await this.options.start(entry.id, entry.dir);
		if (entry.generation !== generation) {
			if (entry.late === "let-go") running.cdp.close();
			else if (!(await this.close(running, entry.dir)))
				this.options.log(`profile ${entry.id}: a Chrome started late did not quit in time`);
			throw late();
		}
		entry.chrome = running;
		entry.usedAt = this.now();
		running.cdp.onClose(() => {
			if (this.halted || entry.stopping || entry.chrome !== running) return;
			entry.chrome = null;
			if (entry.id === DEFAULT_PROFILE) {
				this.set(entry, "starting");
				entry.relauncher?.wentAway();
				return;
			}
			// Gone while it starts: that start fails (`take`), and the profile goes to error.
			if (entry.state !== "running") return;
			entry.stopReason = "exited";
			this.set(entry, "stopped");
			this.options.log(
				`glasstab: profile ${entry.id}: Chrome went away; the profile is stopped, its tabs kept for its next start`,
			);
		});
		await this.options.connect(entry.id, running);
		if (entry.generation !== generation) throw late();
		if (entry.chrome === running) this.set(entry, "running");
		else if (entry.id !== DEFAULT_PROFILE)
			throw new BrowserError("detached", `Chrome for profile ${entry.id} went away as it started`);
		return running;
	}

	/** The default profile's relaunch: when it gives up, `fatal`. */
	private relauncher(entry: Entry): Relauncher {
		return new Relauncher({
			...this.options.relaunch,
			start: async () => {
				await this.take(entry);
				return entry.chrome !== null;
			},
			giveUp: (why) => {
				entry.chrome = null;
				this.set(entry, "error", why);
				this.options.fatal(why);
			},
			log: this.options.log,
		});
	}

	private set(entry: Entry, state: ProfileState, error?: string): void {
		const changed = entry.state !== state || entry.error !== error;
		entry.state = state;
		if (state !== "stopped") entry.stopReason = null;
		if (state === "error" && error !== undefined) entry.error = error;
		else delete entry.error;
		if (!changed) return;
		const status = this.statusOf(entry.id);
		for (const listener of this.listeners)
			try {
				listener(status);
			} catch (error) {
				this.options.log(`profiles: a listener failed: ${errorText(error)}`);
			}
	}
}
