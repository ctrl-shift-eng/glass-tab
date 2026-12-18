// Shared test helpers for the page engine: a scripted CDP port whose answers a test sets per method, and whose
// events a test sends. It has no tests of its own.

import type { CdpListener, CdpParams, CdpPort } from "./cdp.js";

export type Answer = (params: CdpParams, session?: string) => unknown;

export interface SentCall {
	method: string;
	params: CdpParams;
	session?: string;
}

/** A browser connection that answers each method as the test says (`{}` by default) and records every call. */
export class FakePort implements CdpPort {
	readonly calls: Array<SentCall> = [];
	private readonly answers = new Map<string, Answer>();
	private readonly listeners = new Set<CdpListener>();

	answer(method: string, answer: Answer | object): this {
		this.answers.set(method, typeof answer === "function" ? (answer as Answer) : () => answer);
		return this;
	}

	send<T = CdpParams>(method: string, params?: object, sessionId?: string): Promise<T> {
		const p = (params ?? {}) as CdpParams;
		this.calls.push({
			method,
			params: p,
			...(sessionId !== undefined ? { session: sessionId } : {}),
		});
		const answer = this.answers.get(method);
		return Promise.resolve().then(() => (answer ? answer(p, sessionId) : {}) as T);
	}

	on(listener: CdpListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	emit(method: string, params: CdpParams, session?: string): void {
		for (const listener of [...this.listeners]) listener(method, params, session);
	}

	/** The calls of one method, in order. */
	sent(method: string): Array<CdpParams> {
		return this.calls.filter((c) => c.method === method).map((c) => c.params);
	}

	get listening(): number {
		return this.listeners.size;
	}
}
