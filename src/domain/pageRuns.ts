// Runs of page plugins' actions: what a run is, how its status moves, which tab it takes, which queued runs start,
// and how it is shown in a list or in full. Pure: the run manager (src/main/pageRuns.ts) acts on it.

import type { PluginRunResult } from "../plugin.js";

export const RUN_STATUSES = ["queued", "running", "completed", "failed", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export function isRunStatus(value: unknown): value is RunStatus {
	return typeof value === "string" && (RUN_STATUSES as ReadonlyArray<string>).includes(value);
}

export function isFinished(status: RunStatus): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/** The moves a run's status may make. A finished run never moves again. */
const MOVES: Readonly<Record<RunStatus, ReadonlyArray<RunStatus>>> = {
	queued: ["running", "failed", "cancelled"],
	running: ["completed", "failed", "cancelled"],
	completed: [],
	failed: [],
	cancelled: [],
};

export function canMove(from: RunStatus, to: RunStatus): boolean {
	return MOVES[from].includes(to);
}

export const RUN_LIMITS = {
	/** Steps a run keeps; past it, the newest replaces the last. */
	steps: 100,
	label: 200,
	reason: 1000,
	/** An action's input, as JSON. */
	input: 256 * 1024,
	/** An action's result, as JSON. */
	result: 64 * 1024,
	/** How long a tab a run opens is given to load. */
	pageStartMs: 60_000,
	/** The longest an action may take. */
	actionMs: 20 * 60_000,
	/** The longest one wait for a run lasts. */
	waitMs: 10 * 60_000,
	/** Finished runs kept; the oldest go first. */
	kept: 500,
} as const;

/** A run id: `r` and lowercase letters and digits. */
export const RUN_ID = /^r[a-z0-9]{6,40}$/;

export function isRunId(value: unknown): value is string {
	return typeof value === "string" && RUN_ID.test(value);
}

/** A new run id: time first, so ids sort by when they were made, then a random tail. */
export function newRunId(now: number, random: Uint8Array): string {
	const tail = Array.from(random.subarray(0, 5), function base36(byte) {
		return (byte % 36).toString(36);
	}).join("");
	return `r${now.toString(36)}${tail}`;
}

export interface RunStep {
	n: number;
	label: string;
	at: number;
}

/** A run, as it is kept on disk and answered in full. */
export interface Run {
	id: string;
	plugin: string;
	action: string;
	/** The checked input. */
	input: Record<string, unknown>;
	status: RunStatus;
	/** The browser profile it runs in. */
	profile: string;
	/** The tab it runs on, once it has one. */
	tabId?: string;
	/** The run opened its tab. */
	openedTab: boolean;
	steps: Array<RunStep>;
	/** Why it failed or was cancelled. */
	reason?: string;
	/** What the action returned. */
	result?: PluginRunResult;
	/** The ids of the items it saved. */
	items: Array<string>;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
}

/** A run as a list shows it: no input, no result, its newest step only. */
export interface RunSummary {
	id: string;
	plugin: string;
	action: string;
	status: RunStatus;
	profile: string;
	tabId?: string;
	step?: string;
	reason?: string;
	items: number;
	createdAt: number;
	endedAt?: number;
	/** How long it ran or has run (ms), once started. */
	durationMs?: number;
}

export function runSummary(run: Run, now: number): RunSummary {
	const last = run.steps.at(-1);
	return {
		id: run.id,
		plugin: run.plugin,
		action: run.action,
		status: run.status,
		profile: run.profile,
		...(run.tabId ? { tabId: run.tabId } : {}),
		...(last ? { step: `${last.n}. ${last.label}` } : {}),
		...(run.reason ? { reason: run.reason } : {}),
		items: run.items.length,
		createdAt: run.createdAt,
		...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
		...(run.startedAt !== undefined ? { durationMs: (run.endedAt ?? now) - run.startedAt } : {}),
	};
}

/** A run in full, as `get_page_run` answers it: a copy, so a caller never changes the kept one. */
export function runDetail(run: Run): Run {
	return structuredClone(run);
}

/** A step said by the action: its label cut to the limit, the newest kept once the list is full. */
export function withStep(steps: ReadonlyArray<RunStep>, step: RunStep): Array<RunStep> {
	const clean = { ...step, label: step.label.slice(0, RUN_LIMITS.label) };
	const kept = [...steps];
	if (kept.length >= RUN_LIMITS.steps) kept[kept.length - 1] = clean;
	else kept.push(clean);
	return kept;
}

/** A reason cut to its limit. */
export function runReason(reason: string): string {
	return reason.slice(0, RUN_LIMITS.reason);
}

/** A tab a run could use. */
export interface RunTab {
	id: string;
	url: string;
	profile: string;
}

/** The tab a run should take: one in its profile on the plugin's site that no run holds. Null: open one. */
export function idleTab(
	tabs: ReadonlyArray<RunTab>,
	profile: string,
	matches: (url: string) => boolean,
	busy: ReadonlySet<string>,
): RunTab | null {
	return (
		tabs.find(function free(tab) {
			return tab.profile === profile && !busy.has(tab.id) && matches(tab.url);
		}) ?? null
	);
}

/**
 * Which queued runs start now: oldest first, each plugin in each profile up to its cap, counting the runs it has
 * running already.
 */
export function startable<R extends Pick<Run, "id" | "plugin" | "profile" | "createdAt">>(
	queued: ReadonlyArray<R>,
	running: ReadonlyArray<Pick<Run, "plugin" | "profile">>,
	capOf: (plugin: string) => number,
): Array<R> {
	const counts = new Map<string, number>();
	function slot(run: Pick<Run, "plugin" | "profile">): string {
		return `${run.plugin} ${run.profile}`;
	}
	for (const run of running) counts.set(slot(run), (counts.get(slot(run)) ?? 0) + 1);
	const out: Array<R> = [];
	const oldestFirst = [...queued].sort(function byAge(a, b) {
		return a.createdAt - b.createdAt;
	});
	for (const run of oldestFirst) {
		const n = counts.get(slot(run)) ?? 0;
		if (n >= capOf(run.plugin)) continue;
		counts.set(slot(run), n + 1);
		out.push(run);
	}
	return out;
}

/** A run read back from disk, when it is whole. Pure. */
export function parseRun(value: unknown): Run | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const r = value as Record<string, unknown>;
	if (!isRunId(r.id) || typeof r.plugin !== "string" || typeof r.action !== "string") return null;
	if (!isRunStatus(r.status) || typeof r.profile !== "string") return null;
	if (typeof r.createdAt !== "number" || !Array.isArray(r.steps) || !Array.isArray(r.items))
		return null;
	if (typeof r.input !== "object" || r.input === null || Array.isArray(r.input)) return null;
	return value as Run;
}
