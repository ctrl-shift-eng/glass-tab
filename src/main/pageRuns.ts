// Runs of page plugins' actions. An agent starts one (`run_page_action`); it goes from queued to running to
// completed, failed or cancelled. Each run takes one tab: the one it was given, an idle tab in its profile on the
// plugin's site, or one it opens at the plugin's `home`. A plugin's runs in one profile go up to its page cap at
// once; the rest wait their turn, oldest first. The action says each step as it begins (`progress`).
//
// A tab the run opened closes when the run completes, unless the action keeps it open; after a failure it stays
// open for a person to look at. A run that is cancelled or times out is settled at once; its tab is held until the
// action itself has stopped, so the next run never fights it.
//
// Each run is one JSON file in `<home>/runs/`, written whole on every change. At start (`boot`), a run the last
// daemon left queued or running is marked failed: nothing goes on with it now.

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isTabId } from "../domain/browser.js";
import {
	canMove,
	idleTab,
	isFinished,
	isRunId,
	newRunId,
	parseRun,
	RUN_LIMITS,
	type Run,
	type RunStatus,
	type RunSummary,
	type RunTab,
	runDetail,
	runReason,
	runSummary,
	startable,
	withStep,
} from "../domain/pageRuns.js";
import type { PluginManifest } from "../plugin.js";
import type { ActionOutcome, ActionRequest } from "./pluginHost.js";
import { DEFAULT_PROFILE } from "./profiles.js";
import type { Tabs } from "./tabs.js";

/** What runs need of the tabs. */
export interface RunTabs {
	/** Every tab: `ready` once its page is attached and loaded. */
	list(): Array<RunTab & { ready: boolean }>;
	/** A new tab at `url` in the profile's Chrome; its id. */
	open(url: string, profile: string): Promise<string>;
	close(id: string): void;
}

/** What runs need of the plugin host (pluginHost.ts). */
export interface RunActions {
	getPlugin(id: string): { manifest: PluginManifest } | undefined;
	checkRequest(
		plugin: string,
		action: string,
		input: unknown,
	): { ok: true; input: Record<string, unknown> } | { ok: false; error: string };
	matches(plugin: string, url: string): boolean;
	runAction(request: ActionRequest): Promise<ActionOutcome>;
}

export interface StartRun {
	plugin: string;
	action: string;
	input?: unknown;
	/** The tab to run on. None: an idle one on the plugin's site in the profile, or a new one at its home. */
	tabId?: string;
	/** The browser profile to run in. None: the tab's, when `tabId` names one, else `default`. */
	profile?: string;
}

export interface RunFilter {
	plugin?: string;
	status?: RunStatus;
	tabId?: string;
	/** Default 50. */
	limit?: number;
}

export interface PageRunsOptions {
	/** `<home>/runs`. */
	dir: string;
	now?: () => number;
	log?: (line: string) => void;
	/** How long an action may take. Default `RUN_LIMITS.actionMs`. */
	actionMs?: number;
	/** How long a tab the run opened may take to reach the plugin's site. Default `RUN_LIMITS.pageStartMs`. */
	pageStartMs?: number;
	/** Whether a profile exists. Default: only `default`. */
	hasProfile?: (id: string) => boolean;
	/** How often an opened tab is looked at while it loads (ms). Default 200. */
	pollMs?: number;
}

/** A refused request: no such run, plugin or action, bad input, a tab in another profile. */
export class RunRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RunRefused";
	}
}

/** The run's action ended early: it was cancelled or timed out. */
class Stopped extends Error {}

interface Running {
	run: Run;
	controller: AbortController;
	/** The tab it holds, from when it has one until its action has stopped. */
	tabId?: string;
	done: Promise<void>;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

export class PageRuns {
	private readonly runs = new Map<string, Run>();
	/** Runs waiting their turn, by id, oldest first. */
	private readonly queued: Array<string> = [];
	private readonly running = new Map<string, Running>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private readonly now: () => number;
	private readonly log: (line: string) => void;
	/** Tab taking goes one run at a time, so two runs never take the same tab. */
	private taking: Promise<unknown> = Promise.resolve();
	private disposed = false;

	constructor(
		private readonly tabs: RunTabs,
		private readonly actions: RunActions,
		private readonly options: PageRunsOptions,
	) {
		this.now = options.now ?? Date.now;
		this.log = options.log ?? console.error;
	}

	// Disk ---------------------------------------------------------------------------------------------------------

	private file(id: string): string {
		return join(this.options.dir, `${id}.json`);
	}

	/** Writes a run whole: to a temporary name, then renamed over its file. A failed write is logged, not thrown. */
	private save(run: Run): void {
		try {
			mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
			const temporary = `${this.file(run.id)}.${randomBytes(4).toString("hex")}.tmp`;
			writeFileSync(temporary, JSON.stringify(run), { mode: 0o600 });
			renameSync(temporary, this.file(run.id));
		} catch (error) {
			this.log(`page runs: run ${run.id} was not written: ${errorText(error)}`);
		}
	}

	/**
	 * Reads the runs back. Runs the last daemon left queued or running are marked failed, as nothing goes on with them
	 * now. Unreadable files are skipped and logged.
	 */
	boot(): void {
		let names: Array<string> = [];
		try {
			names = readdirSync(this.options.dir);
		} catch {
			return;
		}
		let abandoned = 0;
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			let run: Run | null = null;
			try {
				run = parseRun(JSON.parse(readFileSync(join(this.options.dir, name), "utf8")));
			} catch {
				run = null;
			}
			if (!run || `${run.id}.json` !== name) {
				this.log(`page runs: ${name} is not a run; skipped`);
				continue;
			}
			if (!isFinished(run.status)) {
				abandoned++;
				Object.assign(run, {
					status: "failed",
					reason: "GlassTab restarted while the run was queued or running; start it again",
					endedAt: this.now(),
				});
				this.save(run);
			}
			this.runs.set(run.id, run);
		}
		if (abandoned) this.log(`page runs: ${abandoned} left by the last start marked failed`);
		this.trim();
	}

	/** Keeps the newest `RUN_LIMITS.kept` finished runs; older ones and their files go. */
	private trim(): void {
		const finished = [...this.runs.values()]
			.filter((r) => isFinished(r.status))
			.sort((a, b) => a.createdAt - b.createdAt);
		for (const run of finished.slice(0, Math.max(0, finished.length - RUN_LIMITS.kept))) {
			this.runs.delete(run.id);
			rmSync(this.file(run.id), { force: true });
		}
	}

	// Starting -----------------------------------------------------------------------------------------------------

	/** Starts a run: checked at once (throws `RunRefused`), queued, and begun when its turn comes. */
	startRun(request: StartRun): Run {
		if (this.disposed) throw new RunRefused("GlassTab is stopping");
		const checked = this.actions.checkRequest(request.plugin, request.action, request.input);
		if (!checked.ok) throw new RunRefused(checked.error);
		if (JSON.stringify(checked.input).length > RUN_LIMITS.input)
			throw new RunRefused(`input is over ${RUN_LIMITS.input} characters as JSON`);
		let profile = request.profile ?? DEFAULT_PROFILE;
		if (request.tabId !== undefined) {
			if (!isTabId(request.tabId)) throw new RunRefused(`${request.tabId} is not a tab id`);
			const tab = this.tabs.list().find((t) => t.id === request.tabId);
			if (!tab) throw new RunRefused(`no tab ${request.tabId}`);
			if (request.profile !== undefined && request.profile !== tab.profile)
				throw new RunRefused(`tab ${tab.id} is in profile ${tab.profile}, not ${request.profile}`);
			profile = tab.profile;
		} else if (profile !== DEFAULT_PROFILE && !(this.options.hasProfile?.(profile) ?? false))
			throw new RunRefused(`no profile ${profile}`);
		const now = this.now();
		const run: Run = {
			id: newRunId(now, randomBytes(5)),
			plugin: request.plugin,
			action: request.action,
			input: checked.input,
			status: "queued",
			profile,
			...(request.tabId !== undefined ? { tabId: request.tabId } : {}),
			openedTab: false,
			steps: [],
			items: [],
			createdAt: now,
		};
		this.runs.set(run.id, run);
		this.queued.push(run.id);
		this.save(run);
		this.pump();
		return runDetail(run);
	}

	/** Starts a run and waits for it to finish, up to `timeoutMs`. */
	async runPageAction(request: StartRun, timeoutMs: number = RUN_LIMITS.waitMs): Promise<Run> {
		const run = this.startRun(request);
		return this.waitForRun(run.id, timeoutMs);
	}

	private capOf(plugin: string): number {
		return this.actions.getPlugin(plugin)?.manifest.pageCap ?? 1;
	}

	/** Begins every queued run whose turn it is. */
	private pump(): void {
		if (this.disposed) return;
		const held = new Set(this.heldTabs());
		const waiting: Array<Run> = [];
		for (const id of this.queued) {
			const run = this.runs.get(id);
			if (!run) continue;
			// A run given a tab another run holds waits for it.
			if (run.tabId !== undefined) {
				if (held.has(run.tabId)) continue;
				held.add(run.tabId);
			}
			waiting.push(run);
		}
		const running = [...this.running.values()].map((r) => r.run);
		for (const run of startable(waiting, running, (p) => this.capOf(p))) this.begin(run);
	}

	/** Tabs held by runs: given to a queued run's start, or held by a running one. */
	private heldTabs(): Array<string> {
		return [...this.running.values()]
			.map((r) => r.tabId ?? r.run.tabId)
			.filter((t): t is string => t !== undefined);
	}

	private begin(run: Run): void {
		const at = this.queued.indexOf(run.id);
		if (at >= 0) this.queued.splice(at, 1);
		const entry: Running = {
			run,
			controller: new AbortController(),
			...(run.tabId !== undefined ? { tabId: run.tabId } : {}),
			done: Promise.resolve(),
		};
		this.running.set(run.id, entry);
		entry.done = this.execute(entry).finally(() => {
			this.running.delete(run.id);
			this.pump();
		});
	}

	// Running ------------------------------------------------------------------------------------------------------

	private async execute(entry: Running): Promise<void> {
		const { run, controller } = entry;
		const manifest = this.actions.getPlugin(run.plugin)?.manifest;
		const actionMs = this.options.actionMs ?? RUN_LIMITS.actionMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let action: Promise<ActionOutcome> | null = null;
		try {
			if (!manifest) throw new Error(`no page plugin ${run.plugin} is loaded`);
			const tabId = await this.take(run, manifest, controller.signal);
			if (controller.signal.aborted) throw new Stopped("stopped");
			entry.tabId = tabId;
			this.update(run, { tabId });
			this.move(run, "running", { startedAt: this.now() });
			timer = setTimeout(() => {
				this.finish(run, "failed", {
					reason: `the action took longer than ${Math.round(actionMs / 1000)}s and was stopped`,
				});
				controller.abort(new Stopped("timed out"));
			}, actionMs);
			// The daemon's server keeps the process alive; a run's timer alone never does.
			timer.unref?.();
			action = this.actions.runAction({
				tabId,
				plugin: run.plugin,
				action: run.action,
				input: run.input,
				runId: run.id,
				signal: controller.signal,
			});
			const outcome = await Promise.race([action, this.aborted(controller.signal)]);
			this.finish(run, "completed", { result: outcome.result, items: outcome.items });
			const keep = manifest.actions[run.action]?.keepTabOpen ?? false;
			if (run.openedTab && !keep) {
				try {
					this.tabs.close(tabId);
				} catch {
					// Already gone.
				}
			}
		} catch (error) {
			if (!(error instanceof Stopped)) this.finish(run, "failed", { reason: errorText(error) });
		} finally {
			clearTimeout(timer);
			// The tab stays held until the action itself has stopped.
			if (action)
				await action.then(
					() => {},
					() => {},
				);
		}
	}

	/** Rejects with `Stopped` once the run gives up on its action. */
	private aborted(signal: AbortSignal): Promise<never> {
		return new Promise(function wait(_, fail) {
			if (signal.aborted) fail(new Stopped("stopped"));
			else
				signal.addEventListener("abort", function stopped() {
					fail(new Stopped("stopped"));
				});
		});
	}

	/** The tab the run takes, one run at a time. */
	private take(run: Run, manifest: PluginManifest, signal: AbortSignal): Promise<string> {
		const next = this.taking.then(() => this.takeNow(run, manifest, signal));
		this.taking = next.catch(() => {});
		return next;
	}

	private async takeNow(run: Run, manifest: PluginManifest, signal: AbortSignal): Promise<string> {
		if (signal.aborted) throw new Stopped("stopped");
		const tabs = this.tabs.list();
		if (run.tabId !== undefined) {
			if (!tabs.some((t) => t.id === run.tabId)) throw new Error(`tab ${run.tabId} is gone`);
			return run.tabId;
		}
		const busy = new Set(
			[...this.running.values()]
				.filter((r) => r.run.id !== run.id)
				.map((r) => r.tabId)
				.filter((t): t is string => t !== undefined),
		);
		const idle = idleTab(
			tabs.filter((t) => t.ready),
			run.profile,
			(url) => this.actions.matches(run.plugin, url),
			busy,
		);
		if (idle) return idle.id;
		if (!manifest.home)
			throw new Error(
				`no tab in profile ${run.profile} is on a page ${manifest.name} runs on, and it names no home to open: open one and pass its tabId`,
			);
		const opened = await this.tabs.open(manifest.home, run.profile);
		this.update(run, { tabId: opened, openedTab: true });
		const end = this.now() + (this.options.pageStartMs ?? RUN_LIMITS.pageStartMs);
		for (;;) {
			if (signal.aborted) throw new Stopped("stopped");
			const tab = this.tabs.list().find((t) => t.id === opened);
			if (!tab) throw new Error(`the tab it opened (${opened}) is gone`);
			if (tab.ready && this.actions.matches(run.plugin, tab.url)) return opened;
			if (this.now() > end)
				throw new Error(
					`the tab it opened (${opened}) did not reach a page ${manifest.name} runs on (${tab.url || "no address"})`,
				);
			await sleep(this.options.pollMs ?? 200);
		}
	}

	// Changes ------------------------------------------------------------------------------------------------------

	private update(run: Run, change: Partial<Run>): void {
		Object.assign(run, change);
		this.save(run);
	}

	private move(run: Run, status: RunStatus, change: Partial<Run> = {}): boolean {
		if (!canMove(run.status, status)) return false;
		this.update(run, { ...change, status });
		return true;
	}

	/** Moves a run to a finished status, once; its waiters are woken. */
	private finish(
		run: Run,
		status: "completed" | "failed" | "cancelled",
		change: Partial<Run>,
	): void {
		const clean =
			change.reason !== undefined ? { ...change, reason: runReason(change.reason) } : change;
		if (!this.move(run, status, { ...clean, endedAt: this.now() })) return;
		if (status === "failed")
			this.log(`page runs: ${run.plugin}.${run.action} (${run.id}) failed: ${run.reason}`);
		for (const wake of this.waiters.get(run.id) ?? []) wake();
		this.waiters.delete(run.id);
		this.trim();
	}

	/** A step of run `id` began (the plugin host's `progress`). A finished run's steps are not changed. */
	progress(id: string, step: number, label: string): void {
		const run = this.runs.get(id);
		if (run?.status !== "running") return;
		this.update(run, { steps: withStep(run.steps, { n: step, label, at: this.now() }) });
	}

	/** Cancels a queued or running run. A finished one is answered as it is. Throws `RunRefused` for no such run. */
	cancelRun(id: string, reason = "cancelled"): Run {
		const run = this.runs.get(id);
		if (!isRunId(id) || !run) throw new RunRefused(`no page run ${id}`);
		if (isFinished(run.status)) return runDetail(run);
		const at = this.queued.indexOf(id);
		if (at >= 0) this.queued.splice(at, 1);
		this.finish(run, "cancelled", { reason });
		this.running.get(id)?.controller.abort(new Stopped("cancelled"));
		this.pump();
		return runDetail(run);
	}

	// Reading ------------------------------------------------------------------------------------------------------

	/** Runs, newest first. */
	listRuns(filter: RunFilter = {}): Array<RunSummary> {
		const now = this.now();
		return [...this.runs.values()]
			.filter(
				(r) =>
					(!filter.plugin || r.plugin === filter.plugin) &&
					(!filter.status || r.status === filter.status) &&
					(!filter.tabId || r.tabId === filter.tabId),
			)
			.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
			.slice(0, Math.max(0, filter.limit ?? 50))
			.map((r) => runSummary(r, now));
	}

	/** A run in full. Null: no such run. */
	getRun(id: string): Run | null {
		const run = this.runs.get(id);
		return run ? runDetail(run) : null;
	}

	/**
	 * The run once it has finished, or as it is after `timeoutMs` (at most `RUN_LIMITS.waitMs`). Throws `RunRefused`
	 * for no such run.
	 */
	waitForRun(id: string, timeoutMs: number = RUN_LIMITS.waitMs): Promise<Run> {
		const run = this.runs.get(id);
		if (!run) return Promise.reject(new RunRefused(`no page run ${id}`));
		if (isFinished(run.status)) return Promise.resolve(runDetail(run));
		const ms = Math.max(0, Math.min(timeoutMs, RUN_LIMITS.waitMs));
		return new Promise((done) => {
			const waiters = this.waiters.get(id) ?? new Set<() => void>();
			this.waiters.set(id, waiters);
			const timer = setTimeout(wake, ms);
			timer.unref?.();
			function wake(): void {
				clearTimeout(timer);
				waiters.delete(wake);
				done(runDetail(run as Run));
			}
			waiters.add(wake);
		});
	}

	/** Every run begun so far has stopped. */
	async settled(): Promise<void> {
		while (this.running.size > 0) await Promise.all([...this.running.values()].map((r) => r.done));
	}

	/** Stops: queued and running runs are cancelled, and their actions told to stop. */
	async dispose(): Promise<void> {
		// Stopping first, so a cancel never begins a queued run.
		this.disposed = true;
		for (const id of [...this.queued, ...this.running.keys()])
			this.cancelRun(id, "GlassTab stopped while the run was queued or running");
		await this.settled();
	}
}

/** The run tabs over the live tab registry. */
export function browserRunTabs(tabs: Pick<Tabs, "list" | "open" | "close">): RunTabs {
	return {
		list() {
			return tabs.list().map((t) => ({
				id: t.id,
				url: t.url,
				profile: t.profile,
				ready: t.attached && !t.loading,
			}));
		},
		async open(url, profile) {
			return (await tabs.open(url, { profile })).id;
		},
		close(id) {
			tabs.close(id);
		},
	};
}
