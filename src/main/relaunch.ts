// Starting the default profile's Chrome again when it goes away under the running daemon. Each time Chrome goes
// away is counted once; a retry that fails is not another going-away. One relaunch runs at a time, so the closed
// socket of a Chrome that dies while it is being started cannot start a second one. Past `limit` goings-away in
// `windowMs`, or `tries` failed starts in a row, it gives up.

import { errorText } from "../domain/browser.js";

export interface RelaunchOptions {
	/** Starts Chrome and takes its tabs. True when Chrome is up after it; throws when it could not start. */
	start: () => Promise<boolean>;
	/** No more starting: why. */
	giveUp: (why: string) => void;
	log: (line: string) => void;
	/** Goings-away allowed in `windowMs`. Default 5 in 5 minutes. */
	limit?: number;
	windowMs?: number;
	/** Failed starts in a row before giving up. Default 5. */
	tries?: number;
	firstDelayMs?: number;
	retryMs?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

function realSleep(ms: number): Promise<void> {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

export class Relauncher {
	private readonly gone: Array<number> = [];
	private current: Promise<void> | null = null;
	private stopped = false;

	constructor(private readonly options: RelaunchOptions) {}

	/** The relaunch in flight, if any. */
	get running(): Promise<void> | null {
		return this.current;
	}

	/** Nothing more is started. */
	stop(): void {
		this.stopped = true;
	}

	/** Chrome went away: count it, and start it again unless a relaunch already runs. */
	wentAway(): void {
		if (this.stopped) return;
		const now = (this.options.now ?? Date.now)();
		const windowMs = this.options.windowMs ?? 5 * 60 * 1000;
		const limit = this.options.limit ?? 5;
		while (this.gone[0] !== undefined && this.gone[0] < now - windowMs) this.gone.shift();
		this.gone.push(now);
		if (this.gone.length > limit) {
			this.stopped = true;
			this.options.giveUp(
				`Chrome went away ${this.gone.length} times in ${Math.round(windowMs / 60_000)} minutes`,
			);
			return;
		}
		if (!this.current)
			this.current = this.relaunch().finally(() => {
				this.current = null;
			});
	}

	private async relaunch(): Promise<void> {
		const sleep = this.options.sleep ?? realSleep;
		const tries = this.options.tries ?? 5;
		await sleep(this.options.firstDelayMs ?? 1000);
		let failures = 0;
		while (!this.stopped) {
			this.options.log("glasstab: Chrome went away; starting it again");
			try {
				// Up: done. Gone again while it was being taken: go round once more, as the same relaunch.
				if (await this.options.start()) return;
				await sleep(this.options.retryMs ?? 5000);
			} catch (error) {
				// Stopped while it started: that start's failure is no reason to give up.
				if (this.stopped) return;
				failures++;
				this.options.log(`glasstab: could not start Chrome again: ${errorText(error)}`);
				if (failures >= tries) {
					this.stopped = true;
					this.options.giveUp(`Chrome did not start ${failures} times in a row`);
					return;
				}
				await sleep(this.options.retryMs ?? 5000);
			}
		}
	}
}
