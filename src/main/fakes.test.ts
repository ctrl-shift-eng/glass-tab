// Shared test helpers: a fake browser behind a fake socket, a tiny zip writer, and throwaway folders. It has no
// tests of its own.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { Cdp, type SocketLike } from "./cdp.js";
import { crc32 } from "./zip.js";

/** A throwaway folder, and how to remove it. */
export function tempDir(prefix: string): { dir: string; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), `glasstab-${prefix}-`));
	return {
		dir,
		done() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Waits for queued microtasks and timers to run. */
export function tick(ms = 0): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

/** Waits until `check` holds, up to `ms`. */
export async function until(check: () => boolean, ms = 2000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await tick(5);
	}
}

type Reply = { result: object } | { error: string };

export interface FakePage {
	targetId: string;
	session: string;
	url: string;
	title: string;
	openerId?: string;
	windowId: number;
	visibility: string;
}

/** A browser behind a fake socket: pages made, attached, navigated, destroyed; commands can be made to fail. */
export class FakeChrome implements SocketLike {
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	readonly pages = new Map<string, FakePage>();
	readonly failing = new Set<string>();
	/** Pages navigated here never finish loading. */
	stall = false;
	/** New pages are not attached. */
	attachLater = false;
	/** Every command sent, as `method` or `method targetId`. */
	readonly sent: Array<string> = [];
	/** Every command sent, with its params and session. */
	readonly calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> =
		[];
	/** Response bodies by request id. */
	readonly bodies = new Map<string, { body: string; base64Encoded?: boolean }>();
	readonly postData = new Map<string, string>();
	readonly windows = new Map<number, { width: number; height: number; windowState: string }>();
	private next = 0;
	readonly cdp: Cdp;

	constructor(readonly name: string) {
		this.cdp = new Cdp(this, () => {});
		this.windows.set(1, { width: 1200, height: 800, windowState: "normal" });
	}

	close(): void {}

	/** Chrome quits: the socket closes. */
	quit(): void {
		this.onclose?.({});
	}

	/** A page there before the daemon: attached when auto-attach is turned on. */
	seed(url: string, openerId?: string): string {
		const n = ++this.next;
		const page: FakePage = {
			targetId: `${this.name}T${n}`,
			session: `${this.name}S${n}`,
			url,
			title: url,
			windowId: 1,
			visibility: "visible",
			...(openerId ? { openerId } : {}),
		};
		this.pages.set(page.targetId, page);
		return page.targetId;
	}

	/** A page a page opened (window.open): attached at once. */
	popup(openerId: string, url: string): string {
		const targetId = this.seed(url, openerId);
		const page = this.pages.get(targetId) as FakePage;
		this.emit("Target.attachedToTarget", { sessionId: page.session, targetInfo: this.info(page) });
		return targetId;
	}

	/** A page that went to `url` by itself. */
	go(targetId: string, url: string): void {
		const page = this.pages.get(targetId);
		if (!page) return;
		page.url = url;
		this.emit("Target.targetInfoChanged", { targetInfo: this.info(page) });
	}

	/** A page closed by hand, or by a quitting browser. */
	destroy(targetId: string): void {
		this.pages.delete(targetId);
		this.emit("Target.targetDestroyed", { targetId });
	}

	/** A browser event, as Chrome sends it. */
	event(method: string, params: object): void {
		this.emit(method, params);
	}

	/** A page's event, on its session. */
	pageEvent(targetId: string, method: string, params: object): void {
		const page = this.pages.get(targetId);
		if (page) this.emit(method, params, page.session);
	}

	sessionOf(targetId: string): string {
		return this.pages.get(targetId)?.session ?? "";
	}

	private emit(method: string, params: object, sessionId?: string): void {
		queueMicrotask(() =>
			this.onmessage?.({
				data: JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }),
			}),
		);
	}

	info(page: FakePage): object {
		return {
			targetId: page.targetId,
			type: "page",
			url: page.url,
			title: page.title,
			...(page.openerId ? { openerId: page.openerId } : {}),
		};
	}

	send(data: string): void {
		const { id, method, params, sessionId } = JSON.parse(data) as {
			id: number;
			method: string;
			params: Record<string, unknown>;
			sessionId?: string;
		};
		this.sent.push(typeof params?.targetId === "string" ? `${method} ${params.targetId}` : method);
		this.calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
		const reply: Reply = this.failing.has(method)
			? { error: `${method} failed` }
			: this.reply(method, params, sessionId);
		queueMicrotask(() =>
			this.onmessage?.({
				data: JSON.stringify(
					"error" in reply ? { id, error: { message: reply.error } } : { id, result: reply.result },
				),
			}),
		);
	}

	private reply(method: string, params: Record<string, unknown>, sessionId?: string): Reply {
		const page = [...this.pages.values()].find((p) => p.session === sessionId);
		switch (method) {
			case "Target.setAutoAttach":
				for (const p of this.pages.values())
					this.emit("Target.attachedToTarget", { sessionId: p.session, targetInfo: this.info(p) });
				return { result: {} };
			case "Target.getTargets":
				return { result: { targetInfos: [...this.pages.values()].map((p) => this.info(p)) } };
			case "Target.attachToTarget": {
				const found = this.pages.get(String(params.targetId));
				if (!found) return { error: "no target" };
				this.emit("Target.attachedToTarget", {
					sessionId: found.session,
					targetInfo: this.info(found),
				});
				return { result: { sessionId: found.session } };
			}
			case "Target.createTarget": {
				const n = ++this.next;
				const made: FakePage = {
					targetId: `${this.name}T${n}`,
					session: `${this.name}S${n}`,
					url: "about:blank",
					title: "",
					windowId: 1,
					visibility: "visible",
				};
				this.pages.set(made.targetId, made);
				if (!this.attachLater)
					this.emit("Target.attachedToTarget", {
						sessionId: made.session,
						targetInfo: this.info(made),
					});
				return { result: { targetId: made.targetId } };
			}
			case "Target.closeTarget": {
				const target = String(params.targetId);
				if (this.pages.has(target)) this.destroy(target);
				return { result: { success: true } };
			}
			case "Target.getTargetInfo": {
				const found = this.pages.get(String(params.targetId));
				return found ? { result: { targetInfo: this.info(found) } } : { error: "no target" };
			}
			case "Page.navigate":
				if (page && !this.stall) {
					page.url = String(params.url);
					page.title = `title of ${page.url}`;
					this.emit("Page.frameStoppedLoading", { frameId: page.targetId }, page.session);
				}
				return { result: { frameId: page?.targetId } };
			case "Page.getFrameTree":
				return {
					result: {
						frameTree: {
							frame: { id: page?.targetId ?? "", url: page?.url ?? "" },
							childFrames: [],
						},
					},
				};
			case "Runtime.evaluate": {
				const expression = String(params.expression);
				if (expression === "document.visibilityState")
					return { result: { result: { value: page?.visibility ?? "visible" } } };
				if (expression.includes("innerWidth"))
					return {
						result: {
							result: {
								value: {
									width: 1180,
									height: 700,
									outerWidth: 1200,
									outerHeight: 800,
									availWidth: 1600,
									availHeight: 1000,
								},
							},
						},
					};
				return { result: { result: { value: expression } } };
			}
			case "Network.getResponseBody": {
				const body = this.bodies.get(String(params.requestId));
				return body ? { result: body } : { error: "No resource with given identifier found" };
			}
			case "Network.getRequestPostData": {
				const body = this.postData.get(String(params.requestId));
				return body !== undefined ? { result: { postData: body } } : { error: "no post data" };
			}
			case "Browser.getWindowForTarget": {
				const found = this.pages.get(String(params.targetId));
				if (!found) return { error: "no target" };
				const bounds = this.windows.get(found.windowId);
				return { result: { windowId: found.windowId, bounds: { left: 0, top: 0, ...bounds } } };
			}
			case "Browser.setWindowBounds": {
				const window = this.windows.get(Number(params.windowId));
				if (!window) return { error: "no window" };
				const bounds = params.bounds as Record<string, unknown>;
				if (typeof bounds.windowState === "string") window.windowState = bounds.windowState;
				if (typeof bounds.width === "number") window.width = bounds.width;
				if (typeof bounds.height === "number") window.height = bounds.height;
				return { result: {} };
			}
			case "Browser.getWindowBounds": {
				const window = this.windows.get(Number(params.windowId));
				return window
					? { result: { bounds: { left: 0, top: 0, ...window } } }
					: { error: "no window" };
			}
			default:
				return { result: {} };
		}
	}
}

// Zip writing ----------------------------------------------------------------------------------------------------

export interface ZipInput {
	name: string;
	data?: string | Buffer;
	/** Unix mode, type bits included (0o100755 for an executable, 0o120777 for a link). */
	mode?: number;
	/** Store instead of deflate. */
	store?: boolean;
}

/** A zip archive in memory, made on Unix, deflated unless `store`. */
export function makeZip(entries: Array<ZipInput>): Buffer {
	const locals: Array<Buffer> = [];
	const centrals: Array<Buffer> = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
		const method = entry.store || entry.name.endsWith("/") ? 0 : 8;
		const body = method === 8 ? deflateRawSync(data) : data;
		const crc = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x800, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, body);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((3 << 8) | 20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x800, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(name.length, 28);
		const mode = entry.mode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);
		central.writeUInt32LE((mode << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += local.length + name.length + body.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}
