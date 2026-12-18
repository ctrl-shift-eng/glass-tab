// Each tab's console and network log on disk, in `<home>/logs/tabs/<tabId>/console.jsonl` and `network.jsonl`,
// one JSON line per entry, and the downloads log in `<home>/downloads/downloads.jsonl`. Entries arrive here
// already masked (tabs.ts masks with bodyMask.ts before anything is kept).
//
// The policy, so the folder stays bounded:
// - A tab's log file is rotated at `maxBytes` (1 MB): the full file becomes `<kind>.1.jsonl`, replacing the one
//   before. A tab keeps at most 2 MB of console and 2 MB of network.
// - A closed tab's folder gets a `closed` marker. It is removed `keepClosedMs` (7 days) after the tab closed, and
//   beyond the newest `keepClosed` (30) closed tabs. A folder of a tab that is not open and has no marker counts
//   as closed when it was last written. A reopened tab's marker goes away.
// - The downloads log is cut to its newest half once it passes `maxBytes`.
//
// Lines are buffered and written every `flushMs`, and when a tab closes or the daemon quits.

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type ConsoleEntry,
	type DownloadRecord,
	errorText,
	type NetworkEntry,
	TAB_ID,
} from "../domain/browser.js";

export type LogKind = "console" | "network";

/** What the tabs tell the logs on disk (tabs.ts). */
export interface TabLogSink {
	console(tabId: string, entry: ConsoleEntry): void;
	network(tabId: string, entry: NetworkEntry): void;
	opened(tabId: string): void;
	closed(tabId: string): void;
	download(record: DownloadRecord): void;
}

export interface TabLogsOptions {
	/** `<home>/logs/tabs`. */
	dir: string;
	/** `<home>/downloads/downloads.jsonl`. */
	downloads: string;
	maxBytes?: number;
	keepClosedMs?: number;
	keepClosed?: number;
	flushMs?: number;
	now?: () => number;
	log?: (line: string) => void;
}

/** A tab with a log on disk. */
export interface LoggedTab {
	tabId: string;
	closedAt?: number;
	updatedAt: number;
}

const MARKER = "closed";

export const LOG_POLICY = {
	maxBytes: 1024 * 1024,
	keepClosedMs: 7 * 24 * 60 * 60 * 1000,
	keepClosed: 30,
	flushMs: 500,
} as const;

/** The last `limit` lines of a JSONL file that parse, oldest first. A missing file has none. */
export function tailJsonl(file: string, limit: number): Array<unknown> {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const out: Array<unknown> = [];
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
		const line = lines[i]?.trim();
		if (!line) continue;
		try {
			out.push(JSON.parse(line));
		} catch {}
	}
	return out.reverse();
}

function sizeOf(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

export class TabLogs implements TabLogSink {
	private readonly pending = new Map<string, Array<string>>();
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly maxBytes: number;
	private readonly now: () => number;
	private readonly log: (line: string) => void;

	constructor(private readonly options: TabLogsOptions) {
		this.maxBytes = options.maxBytes ?? LOG_POLICY.maxBytes;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? console.error;
		mkdirSync(options.dir, { recursive: true, mode: 0o700 });
		this.timer = setInterval(() => this.flush(), options.flushMs ?? LOG_POLICY.flushMs);
		this.timer.unref?.();
	}

	private file(tabId: string, kind: LogKind, rotated = false): string {
		return join(this.options.dir, tabId, rotated ? `${kind}.1.jsonl` : `${kind}.jsonl`);
	}

	/** Keep an entry in the tab's log. */
	append(tabId: string, kind: LogKind, entry: object): void {
		if (!TAB_ID.test(tabId)) return;
		const key = `${tabId}/${kind}`;
		const lines = this.pending.get(key) ?? [];
		lines.push(JSON.stringify(entry));
		this.pending.set(key, lines);
	}

	console(tabId: string, entry: ConsoleEntry): void {
		this.append(tabId, "console", entry);
	}

	network(tabId: string, entry: NetworkEntry): void {
		this.append(tabId, "network", entry);
	}

	/** Write what is buffered, rotating a file that would pass the cap. */
	flush(): void {
		for (const [key, lines] of this.pending) {
			const [tabId = "", kind = "console"] = key.split("/") as [string, LogKind];
			const file = this.file(tabId, kind);
			const chunk = `${lines.join("\n")}\n`;
			try {
				mkdirSync(join(this.options.dir, tabId), { recursive: true, mode: 0o700 });
				if (sizeOf(file) > 0 && sizeOf(file) + Buffer.byteLength(chunk) > this.maxBytes)
					renameSync(file, this.file(tabId, kind, true));
				appendFileSync(file, chunk, { mode: 0o600 });
			} catch (error) {
				this.log(`logs: ${key}: ${errorText(error)}`);
			}
		}
		this.pending.clear();
	}

	/** The tab is open (again): its folder is not a closed tab's. */
	opened(tabId: string): void {
		if (!TAB_ID.test(tabId)) return;
		rmSync(join(this.options.dir, tabId, MARKER), { force: true });
	}

	/** The tab closed: its log is written out and marked, to be removed later by `sweep`. */
	closed(tabId: string): void {
		if (!TAB_ID.test(tabId)) return;
		this.flush();
		const dir = join(this.options.dir, tabId);
		if (!existsSync(dir)) return;
		writeFileSync(join(dir, MARKER), String(this.now()), { mode: 0o600 });
	}

	/** The newest `limit` entries of a tab's log, oldest first, the rotated file included. */
	read(tabId: string, kind: LogKind, limit: number): Array<unknown> {
		if (!TAB_ID.test(tabId)) return [];
		this.flush();
		const current = tailJsonl(this.file(tabId, kind), limit);
		if (current.length >= limit) return current;
		return [...tailJsonl(this.file(tabId, kind, true), limit - current.length), ...current];
	}

	/** Tabs with a log on disk, open or closed, newest first. */
	tabs(): Array<LoggedTab> {
		const out: Array<LoggedTab> = [];
		let names: Array<string> = [];
		try {
			names = readdirSync(this.options.dir);
		} catch {
			return out;
		}
		for (const tabId of names) {
			if (!TAB_ID.test(tabId)) continue;
			const dir = join(this.options.dir, tabId);
			let updatedAt = 0;
			let closedAt: number | undefined;
			try {
				for (const name of readdirSync(dir)) {
					const at = statSync(join(dir, name)).mtimeMs;
					if (name === MARKER) {
						const said = Number(readFileSync(join(dir, name), "utf8"));
						closedAt = Number.isFinite(said) && said > 0 ? said : at;
					} else updatedAt = Math.max(updatedAt, at);
				}
			} catch {
				continue;
			}
			out.push({ tabId, updatedAt, ...(closedAt !== undefined ? { closedAt } : {}) });
		}
		return out.sort(function newestFirst(a, b) {
			return (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt);
		});
	}

	/** Remove closed tabs' logs past the policy. `open`: the tabs open now, whose logs stay. Answers the removed. */
	sweep(open: ReadonlySet<string>): Array<string> {
		const keepMs = this.options.keepClosedMs ?? LOG_POLICY.keepClosedMs;
		const keep = this.options.keepClosed ?? LOG_POLICY.keepClosed;
		const closed = this.tabs().filter(function notOpen(t) {
			return !open.has(t.tabId);
		});
		const removed: Array<string> = [];
		for (const [index, t] of closed.entries()) {
			const at = t.closedAt ?? t.updatedAt;
			if (index < keep && this.now() - at < keepMs) continue;
			rmSync(join(this.options.dir, t.tabId), { recursive: true, force: true });
			removed.push(t.tabId);
		}
		return removed;
	}

	/** Add a line to the downloads log; past the cap it keeps its newest half. */
	download(record: DownloadRecord): void {
		const file = this.options.downloads;
		try {
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
			if (sizeOf(file) > this.maxBytes) {
				const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
				const kept = lines.slice(Math.floor(lines.length / 2));
				writeFileSync(`${file}.tmp`, `${kept.join("\n")}\n`, { mode: 0o600 });
				renameSync(`${file}.tmp`, file);
			}
		} catch (error) {
			this.log(`logs: downloads: ${errorText(error)}`);
		}
	}

	/** The newest `limit` downloads, newest first. */
	downloads(limit: number): Array<DownloadRecord> {
		return (tailJsonl(this.options.downloads, limit) as Array<DownloadRecord>).reverse();
	}

	dispose(): void {
		clearInterval(this.timer);
		this.flush();
	}
}
