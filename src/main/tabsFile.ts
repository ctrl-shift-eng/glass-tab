// The managed tab list on disk, `<home>/tabs.json`: each tab's id, its last address, its profile and the Chrome
// target it is on. A daemon that restarts attaches to the running Chrome's targets with the same ids; after Chrome
// itself restarted, the tabs are opened again at their last addresses with their ids. Written atomically (a
// temporary file renamed over it), at most every `delayMs` while tabs change, and at once when the daemon stops.
//
// A tab in an extra profile's Chrome names its profile; a default profile's tab names none.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errorText, restoredUrl, TAB_ID, TARGET_ID } from "../domain/browser.js";
import { DEFAULT_PROFILE, profileIdProblem } from "./profiles.js";

/**
 * A saved tab. `profile`: an extra profile's id; none is the default profile. `pending`: its profile's Chrome could
 * not open it again; it is opened at the next start or attach, never taken as closed by hand.
 */
export interface SavedTab {
	id: string;
	url: string;
	profile?: string;
	targetId?: string;
	pending?: true;
}

export interface SavedTabs {
	tabs: Array<SavedTab>;
	focused: string | null;
}

function empty(): SavedTabs {
	return { tabs: [], focused: null };
}

/** The profile a saved tab is in. Pure. */
export function savedProfile(tab: { profile?: string }): string {
	return tab.profile ?? DEFAULT_PROFILE;
}

/** The saved tabs a profile's new Chrome did not open again: they wait for its next start. Pure. */
export function unopened<T extends { id: string }>(
	saved: ReadonlyArray<T>,
	open: ReadonlyArray<{ id: string }>,
): Array<T> {
	const back = new Set(
		open.map(function idOf(tab) {
			return tab.id;
		}),
	);
	return saved.filter(function notBack(tab) {
		return !back.has(tab.id);
	});
}

/** A tab as written: `profile` only for an extra profile. Pure. */
function written(tab: SavedTab): SavedTab {
	const { profile, ...rest } = tab;
	return profile === undefined || profile === DEFAULT_PROFILE ? rest : { ...tab };
}

/**
 * The saved list from the file's text, keeping only well-formed tabs, each id once. A tab with no profile, or
 * `default`, is the default profile's; one with a profile that is not an id is dropped. Pure.
 */
export function parseTabs(text: string): SavedTabs {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return empty();
	}
	if (typeof raw !== "object" || raw === null) return empty();
	const { tabs, focused } = raw as { tabs?: unknown; focused?: unknown };
	if (!Array.isArray(tabs)) return empty();
	const seen = new Set<string>();
	const out: Array<SavedTab> = [];
	for (const tab of tabs as Array<unknown>) {
		if (typeof tab !== "object" || tab === null) continue;
		const { id, url, profile, targetId, pending } = tab as Record<string, unknown>;
		if (typeof id !== "string" || !TAB_ID.test(id) || seen.has(id) || typeof url !== "string")
			continue;
		if (profile !== undefined && (typeof profile !== "string" || profileIdProblem(profile)))
			continue;
		seen.add(id);
		out.push({
			id,
			url: restoredUrl(url),
			...(typeof profile === "string" && profile !== DEFAULT_PROFILE ? { profile } : {}),
			...(typeof targetId === "string" && TARGET_ID.test(targetId) ? { targetId } : {}),
			...(pending === true ? { pending: true as const } : {}),
		});
	}
	return {
		tabs: out,
		focused: typeof focused === "string" && seen.has(focused) ? focused : null,
	};
}

/** The saved list, from the file. A missing or broken file is no tabs. */
export function readTabs(file: string): SavedTabs {
	try {
		return parseTabs(readFileSync(file, "utf8"));
	} catch {
		return empty();
	}
}

/** Writes `tabs` to `file` through a temporary file, so a crash leaves the old list or the new one. */
export function writeTabs(file: string, tabs: SavedTabs): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.tmp`;
	const out: SavedTabs = { tabs: tabs.tabs.map(written), focused: tabs.focused };
	writeFileSync(temp, `${JSON.stringify(out, null, 1)}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** Saves what `read` gives, debounced. `stop` writes once more and ends saving (the daemon is stopping). */
export class TabsSaver {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private stopped = false;

	constructor(
		private readonly file: string,
		private readonly read: () => SavedTabs,
		private readonly delayMs = 500,
		private readonly log: (line: string) => void = console.error,
	) {}

	/** The tabs changed: save soon. */
	changed(): void {
		if (this.stopped || this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.save();
		}, this.delayMs);
		this.timer.unref?.();
	}

	save(): void {
		if (this.stopped) return;
		try {
			writeTabs(this.file, this.read());
		} catch (error) {
			this.log(`tabs.json: ${errorText(error)}`);
		}
	}

	/** Save now, then never again: tabs let go of as the daemon stops must not empty the list. */
	stop(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.save();
		this.stopped = true;
	}
}
