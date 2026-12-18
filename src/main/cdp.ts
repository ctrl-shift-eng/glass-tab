// The Chrome DevTools Protocol over one WebSocket to the browser's endpoint, using Node's built-in `WebSocket`.
// Each tab is a flat session on it (`Target.attachToTarget` or auto-attach with `flatten`): a command for a tab
// carries the tab's session id, and so does every event it sends. Commands without a session go to the browser.
//
// Every command waits for its answer by id, at most `timeoutMs`. When the socket closes (Chrome quit or crashed,
// or the daemon let go), every command in flight fails and `onClose` listeners are told once.

/** A command the browser does not answer in this long has hung (a page busy in a loop, a dialog). */
export const COMMAND_MS = 10_000;

export class CdpError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CdpError";
	}
}

export type CdpParams = Record<string, unknown>;

export type CdpListener = (method: string, params: CdpParams, sessionId?: string) => void;

/** What the tab engine uses of a browser connection: `send` and `on`. A test stands in for it. */
export interface CdpPort {
	send<T = CdpParams>(
		method: string,
		params?: object,
		sessionId?: string,
		timeoutMs?: number,
	): Promise<T>;
	/** Every event, every session's. Returns how to stop listening. */
	on(listener: CdpListener): () => void;
}

/** The part of a WebSocket this client uses, so a test can stand in for it. */
export interface SocketLike {
	send(data: string): void;
	close(): void;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: unknown) => void) | null;
	onerror: ((event: unknown) => void) | null;
}

interface Waiting {
	method: string;
	resolve: (value: CdpParams) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface Message {
	id?: unknown;
	method?: unknown;
	params?: unknown;
	sessionId?: unknown;
	result?: unknown;
	error?: { message?: unknown };
}

function isRecord(value: unknown): value is CdpParams {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One connection to the browser; its tabs are reached through flat sessions. */
export class Cdp implements CdpPort {
	private seq = 0;
	private readonly waiting = new Map<number, Waiting>();
	private readonly listeners = new Set<CdpListener>();
	private readonly closers = new Set<(reason: string) => void>();
	private isOpen = true;
	private reason = "";

	constructor(
		private readonly socket: SocketLike,
		private readonly log: (line: string) => void = console.error,
	) {
		socket.onmessage = (event) => this.message(event.data);
		socket.onclose = () => this.closed("the browser is gone");
		socket.onerror = () => this.closed("the connection to the browser failed");
	}

	/** Opens a socket to `url` (`ws://127.0.0.1:<port>/devtools/browser/<id>`). */
	static connect(url: string, timeoutMs = 5000): Promise<Cdp> {
		return new Promise(function opening(resolve, reject) {
			let socket: WebSocket;
			try {
				socket = new WebSocket(url);
			} catch (error) {
				reject(new CdpError(`cannot reach the browser: ${errorText(error)}`));
				return;
			}
			const timer = setTimeout(function giveUp() {
				socket.onopen = null;
				socket.onerror = null;
				try {
					socket.close();
				} catch {}
				reject(new CdpError("the browser did not answer"));
			}, timeoutMs);
			socket.onopen = function opened() {
				clearTimeout(timer);
				socket.onopen = null;
				socket.onerror = null;
				resolve(new Cdp(socket as unknown as SocketLike));
			};
			socket.onerror = function failed() {
				clearTimeout(timer);
				reject(new CdpError("cannot reach the browser"));
			};
		});
	}

	/** The socket is up. */
	get open(): boolean {
		return this.isOpen;
	}

	/** Commands waiting for an answer now. */
	get inFlight(): number {
		return this.waiting.size;
	}

	send<T = CdpParams>(
		method: string,
		params: object = {},
		sessionId?: string,
		timeoutMs: number = COMMAND_MS,
	): Promise<T> {
		if (!this.isOpen) return Promise.reject(new CdpError(`${method}: ${this.reason}`));
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting.delete(id);
				reject(new CdpError(`${method}: the browser did not answer in ${timeoutMs} ms`));
			}, timeoutMs);
			this.waiting.set(id, {
				method,
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			try {
				this.socket.send(
					JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
				);
			} catch (error) {
				clearTimeout(timer);
				this.waiting.delete(id);
				reject(new CdpError(`${method}: ${errorText(error)}`));
			}
		});
	}

	on(listener: CdpListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * The next event named `method` (on `sessionId`, when given) whose params `match` accepts. Rejects after
	 * `timeoutMs`, or when the socket closes.
	 */
	waitFor(
		method: string,
		options: {
			sessionId?: string;
			timeoutMs?: number;
			match?: (params: CdpParams) => boolean;
		} = {},
	): Promise<CdpParams> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				finish();
				reject(new CdpError(`${method}: no event in ${options.timeoutMs ?? COMMAND_MS} ms`));
			}, options.timeoutMs ?? COMMAND_MS);
			const stop = this.on((name, params, sessionId) => {
				if (name !== method) return;
				if (options.sessionId !== undefined && sessionId !== options.sessionId) return;
				if (options.match && !options.match(params)) return;
				finish();
				resolve(params);
			});
			const stopClose = this.onClose((reason) => {
				finish();
				reject(new CdpError(`${method}: ${reason}`));
			});
			function finish(): void {
				clearTimeout(timer);
				stop();
				stopClose();
			}
		});
	}

	/** A view of one flat session: its commands carry the session id, and it hears only its own events. */
	session(sessionId: string): CdpSession {
		return new CdpSession(this, sessionId);
	}

	/** Called once when the connection is gone, with why. At once if it already is. */
	onClose(closer: (reason: string) => void): () => void {
		if (!this.isOpen) {
			closer(this.reason);
			return function none() {};
		}
		this.closers.add(closer);
		return () => {
			this.closers.delete(closer);
		};
	}

	/** Lets go of the browser. The browser keeps running. */
	close(): void {
		if (!this.isOpen) return;
		try {
			this.socket.close();
		} catch {}
		this.closed("closed here");
	}

	private message(data: unknown): void {
		let message: Message;
		try {
			const parsed: unknown = JSON.parse(String(data));
			if (!isRecord(parsed)) return;
			message = parsed as Message;
		} catch {
			return;
		}
		if (typeof message.id === "number") {
			const waiting = this.waiting.get(message.id);
			if (!waiting) return;
			this.waiting.delete(message.id);
			clearTimeout(waiting.timer);
			if (message.error) {
				const text = typeof message.error.message === "string" ? message.error.message : "failed";
				waiting.reject(new CdpError(`${waiting.method}: ${text}`));
			} else waiting.resolve(isRecord(message.result) ? message.result : {});
			return;
		}
		if (typeof message.method !== "string") return;
		const params = isRecord(message.params) ? message.params : {};
		const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
		for (const listener of [...this.listeners]) {
			try {
				listener(message.method, params, sessionId);
			} catch (error) {
				this.log(`cdp: ${message.method}: ${errorText(error)}`);
			}
		}
	}

	private closed(reason: string): void {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.reason = reason;
		for (const waiting of this.waiting.values()) {
			clearTimeout(waiting.timer);
			waiting.reject(new CdpError(`${waiting.method}: ${reason}`));
		}
		this.waiting.clear();
		this.listeners.clear();
		for (const closer of [...this.closers]) {
			try {
				closer(reason);
			} catch (error) {
				this.log(`cdp: on close: ${errorText(error)}`);
			}
		}
		this.closers.clear();
	}
}

/** One flat session of a `Cdp` connection, as a `CdpPort` of its own. */
export class CdpSession implements CdpPort {
	constructor(
		readonly cdp: Cdp,
		readonly id: string,
	) {}

	send<T = CdpParams>(
		method: string,
		params: object = {},
		_sessionId?: string,
		timeoutMs: number = COMMAND_MS,
	): Promise<T> {
		return this.cdp.send<T>(method, params, this.id, timeoutMs);
	}

	on(listener: CdpListener): () => void {
		return this.cdp.on((method, params, sessionId) => {
			if (sessionId === this.id) listener(method, params, sessionId);
		});
	}

	/** Lets the page go: the session detaches, the page keeps running. */
	detach(): Promise<void> {
		return this.cdp
			.send("Target.detachFromTarget", { sessionId: this.id })
			.then(function done() {})
			.catch(function ignore() {});
	}
}
