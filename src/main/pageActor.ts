// A page plugin's hands on its tab: the `PageActor` of src/domain/locator.ts over the tab's own protocol
// connection. An element is found as a recording names it, an ordered list of targets: role and accessible name
// through Chrome's accessibility tree, then text, test id and CSS through the page's DOM. Input is the browser's
// own (the Input domain), as an agent's page tools give it. The file chooser is intercepted only while an upload
// waits for it, one upload at a time per tab (`ChooserLock`).

import {
	type Downloaded,
	describeLocator,
	GAVE_UP,
	type Locator,
	type PageActor,
	PRESS_BLOCKED,
	type Target,
	targetsOf,
} from "../domain/locator.js";
import type { CdpPort } from "./cdp.js";

/**
 * The tab's file chooser, held by one upload at a time from its interception to its end: an agent's upload
 * (pageControl.ts) and a plugin's (here) share one per tab, so neither takes the other's chooser or ends its
 * interception.
 */
export type ChooserLock = <T>(work: () => Promise<T>) => Promise<T>;

export function chooserLock(): ChooserLock {
	let last: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const run = last.then(work, work);
		last = run.catch(() => {});
		return run;
	};
}

/** What the actor needs of the page beyond its session. */
export type ActorPort = {
	cdp: CdpPort;
	session: string;
	/** Starts what downloads a file and resolves with it once it is whole on disk. */
	download(start: () => Promise<void>, timeoutMs: number): Promise<Downloaded>;
	/** The tab's file chooser lock, shared with its PageControl. */
	chooser: ChooserLock;
};

const WAIT_MS = 30_000;
const POLL_MS = 200;
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ActorError extends Error {}

export class CdpActor implements PageActor {
	constructor(
		private readonly port: ActorPort,
		/** The run's signal: once aborted, no press is begun. */
		private readonly signal?: AbortSignal,
	) {}

	withSignal(signal: AbortSignal): CdpActor {
		return new CdpActor(this.port, signal);
	}

	private send<T = Record<string, unknown>>(method: string, params: object = {}): Promise<T> {
		return this.port.cdp.send<T>(method, params, this.port.session);
	}

	/** The first element any target finds, visible or not; null: none yet. */
	private async findOnce(locator: Locator): Promise<number | null> {
		for (const t of targetsOf(locator)) {
			const found = await this.findTarget(t).catch(() => null);
			if (found !== null) return found;
		}
		return null;
	}

	private async findTarget(t: Target): Promise<number | null> {
		if (t.role || (t.name && !t.text && !t.testId && !t.css)) {
			const { root } = await this.send<{ root: { nodeId: number } }>("DOM.getDocument", {
				depth: 0,
			});
			// By role in Chrome, by name here: its own `accessibleName` filter misses names it computes.
			const { nodes } = await this.send<{
				nodes: Array<{ backendDOMNodeId?: number; ignored?: boolean; name?: { value?: string } }>;
			}>("Accessibility.queryAXTree", { nodeId: root.nodeId, ...(t.role ? { role: t.role } : {}) });
			const name = t.name?.trim();
			return (
				nodes.find(
					(n) => !n.ignored && n.backendDOMNodeId && (!name || n.name?.value?.trim() === name),
				)?.backendDOMNodeId ?? null
			);
		}
		const expression = t.css
			? `document.querySelector(${JSON.stringify(t.css)})`
			: t.testId
				? `document.querySelector(${JSON.stringify(`[data-testid="${t.testId.replace(/"/g, '\\"')}"]`)})`
				: t.text
					? `(() => { const t = ${JSON.stringify(t.text.trim())}; const all = document.evaluate("//body//*[not(self::script) and not(self::style)]", document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); let best = null; for (let i = 0; i < all.snapshotLength; i++) { const e = all.snapshotItem(i); if ((e.innerText || e.textContent || "").trim() === t) best = e; } return best; })()`
					: null;
		if (!expression) return null;
		const r = await this.send<{ result: { objectId?: string; subtype?: string } }>(
			"Runtime.evaluate",
			{
				expression,
			},
		);
		if (!r.result.objectId || r.result.subtype === "null") return null;
		const { node } = await this.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
			objectId: r.result.objectId,
		});
		void this.send("Runtime.releaseObject", { objectId: r.result.objectId }).catch(() => {});
		return node.backendNodeId;
	}

	/** Waits for the locator to find an element, up to `timeoutMs`; throws naming what was looked for. */
	private async find(locator: Locator, timeoutMs = WAIT_MS): Promise<number> {
		const end = Date.now() + timeoutMs;
		for (;;) {
			// A run that gave up stops looking before each try, and after each wait.
			this.stopIfGaveUp(`while looking for ${describeLocator(locator)}`);
			const found = await this.findOnce(locator);
			this.stopIfGaveUp(`while looking for ${describeLocator(locator)}`);
			if (found !== null) return found;
			if (Date.now() > end)
				throw new ActorError(
					`${describeLocator(locator)} was not found within ${Math.round(timeoutMs / 1000)} s`,
				);
			await this.pause(POLL_MS);
		}
	}

	/** Throws once the run's signal is aborted: nothing more is done for a run that gave up. */
	private stopIfGaveUp(where: string): void {
		if (this.signal?.aborted) throw new ActorError(`${GAVE_UP}: stopped ${where}`);
	}

	/** A wait that ends early once the run's signal is aborted. */
	private pause(ms: number): Promise<void> {
		const signal = this.signal;
		if (!signal) return sleep(ms);
		// Already aborted its abort event has fired, so none would end the wait; it ends now.
		if (signal.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
		});
	}

	/** The middle of the element on screen, scrolled into view. */
	private async middle(backendNodeId: number): Promise<{ x: number; y: number }> {
		await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
		const { model } = await this.send<{ model: { content: Array<number> } }>("DOM.getBoxModel", {
			backendNodeId,
		});
		const q = model.content;
		const xs = [q[0], q[2], q[4], q[6]] as Array<number>;
		const ys = [q[1], q[3], q[5], q[7]] as Array<number>;
		return {
			x: (Math.min(...xs) + Math.max(...xs)) / 2,
			y: (Math.min(...ys) + Math.max(...ys)) / 2,
		};
	}

	/**
	 * Hover, then press and release; `pressing` runs between the hover and the press, and `still` (a bound press,
	 * right before the press: it throws when the press must not be begun.
	 */
	private async press(
		x: number,
		y: number,
		pressing: () => void = () => {},
		still: () => Promise<void> = async () => {},
	) {
		await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
		pressing();
		// The last thing before the press: a run that gave up on its action, during the find, the
		// scroll or the hover, begins no press.
		if (this.signal?.aborted)
			throw new ActorError(`${GAVE_UP}: the press was not begun (after the hover)`);
		await still();
		if (this.signal?.aborted)
			throw new ActorError(`${GAVE_UP}: the press was not begun (after the hover)`);
		await this.send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x,
			y,
			button: "left",
			clickCount: 1,
		});
		await this.send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x,
			y,
			button: "left",
			clickCount: 1,
		});
	}

	async goto(url: string, timeoutMs = WAIT_MS): Promise<void> {
		let loaded = () => {};
		const load = new Promise<void>((resolve) => {
			loaded = resolve;
		});
		const stop = this.port.cdp.on((method, _p, session) => {
			if (session === this.port.session && method === "Page.loadEventFired") loaded();
		});
		try {
			// A run that gave up goes nowhere, and stops waiting for the page.
			this.stopIfGaveUp(`before going to ${url}`);
			const r = await this.send<{ errorText?: string }>("Page.navigate", { url });
			// Aborted while the navigation was asked for: no wait for its load.
			this.stopIfGaveUp(`while going to ${url}`);
			if (r.errorText) throw new ActorError(`could not go to ${url}: ${r.errorText}`);
			await Promise.race([load, this.pause(timeoutMs)]);
			this.stopIfGaveUp(`while going to ${url}`);
		} finally {
			stop();
		}
	}

	/** The tab's document now: its main frame and that frame's loader. */
	async documentId(): Promise<string> {
		const { frameTree } = await this.send<{
			frameTree?: { frame?: { id?: string; loaderId?: string } };
		}>("Page.getFrameTree");
		const frame = frameTree?.frame;
		if (!frame?.id || !frame.loaderId)
			throw new ActorError("the tab's document cannot be told (no main frame or loader)");
		return `${frame.id}/${frame.loaderId}`;
	}

	async click(target: Locator, timeoutMs?: number, bound?: { document?: string }): Promise<void> {
		const armed = bound?.document;
		if (!armed) {
			const node = await this.find(target, timeoutMs);
			const { x, y } = await this.middle(node);
			await this.press(x, y);
			return;
		}
		// A press bound to the document it was armed on: any new main-frame document from here on, a
		// document opened for writing (`document.open()`: the same loader, new content), or a document id that is
		// not the armed one right before the press, cancels it with no press begun. So does a press point whose top node
		// is not the armed node or inside it, in the main frame (an iframe or another node over it). A document
		// that replaces it after that last look takes no unguarded press either: the plugin's default-deny guard is on
		// every new document.
		let moved: string | null = null;
		const stop = this.port.cdp.on((method, p, session) => {
			if (session !== this.port.session) return;
			if (method === "Page.frameNavigated") {
				const frame = p.frame as { parentId?: string; url?: string } | undefined;
				if (frame && !frame.parentId)
					moved ??= `the page went to another document (${String(frame.url ?? "").slice(0, 120)})`;
			} else if (method === "Page.documentOpened") {
				const frame = p.frame as { parentId?: string } | undefined;
				if (frame && !frame.parentId)
					moved ??= "the page's document was opened for writing (document.open)";
			}
		});
		const blocked = (why: string) =>
			new ActorError(
				`${PRESS_BLOCKED}: the press was not begun: ${why}, not the one it was armed on`,
			);
		const check = async () => {
			if (moved) throw blocked(moved);
			const now = await this.documentId();
			if (moved) throw blocked(moved);
			if (now !== armed) throw blocked(`the page's document is ${now}`);
		};
		try {
			await check();
			const node = await this.find(target, timeoutMs);
			const middle = await this.middle(node);
			// Whole pixels: the hit test takes them, and the press goes where it looked.
			const x = Math.round(middle.x);
			const y = Math.round(middle.y);
			const frameId = armed.slice(0, armed.indexOf("/"));
			await this.press(
				x,
				y,
				() => {},
				async () => {
					await check();
					await this.hitIs(node, x, y, frameId);
					// The hit test took a round trip: the document is looked at once more, last.
					if (moved) throw blocked(moved);
				},
			);
		} finally {
			stop();
		}
	}

	/**
	 * Throws press-blocked unless the top node at (x, y), as the browser hit-tests it (child frames and user-agent
	 * shadow DOM included), is `node` or inside it, in the main frame `frameId`. Whether it is inside
	 * is asked in an isolated world of the main frame, so the page's own prototypes cannot answer for it. Nothing is
	 * pressed here.
	 */
	private async hitIs(node: number, x: number, y: number, frameId: string): Promise<void> {
		const refuse = (why: string) =>
			new ActorError(`${PRESS_BLOCKED}: the press was not begun: ${why}`);
		let hit: { backendNodeId?: number; frameId?: string };
		try {
			hit = await this.send<{ backendNodeId?: number; frameId?: string }>(
				"DOM.getNodeForLocation",
				{ x, y, includeUserAgentShadowDOM: true },
			);
		} catch (error) {
			throw refuse(
				`the press point (${x}, ${y}) could not be hit-tested (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		if (!hit.backendNodeId) throw refuse(`nothing is at the press point (${x}, ${y})`);
		if (hit.frameId !== frameId)
			throw refuse(
				`the top node at the press point (${x}, ${y}) is in another frame (${hit.frameId ?? "none named"}), not the main frame's armed button`,
			);
		if (hit.backendNodeId === node) return;
		let inside = false;
		const objects: Array<string> = [];
		try {
			const { executionContextId } = await this.send<{ executionContextId: number }>(
				"Page.createIsolatedWorld",
				{ frameId, worldName: "glasstab-press", grantUniveralAccess: false },
			);
			const resolve = async (backendNodeId: number) => {
				const { object } = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", {
					backendNodeId,
					executionContextId,
				});
				if (!object.objectId) throw new Error("no object");
				objects.push(object.objectId);
				return object.objectId;
			};
			const armedNode = await resolve(node);
			const top = await resolve(hit.backendNodeId);
			const r = await this.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", {
				objectId: armedNode,
				functionDeclaration:
					"function (n) { return n instanceof Node && !['IFRAME', 'FRAME', 'OBJECT', 'EMBED'].includes(n.nodeName) && this.contains(n); }",
				arguments: [{ objectId: top }],
				returnByValue: true,
			});
			inside = r.result.value === true;
		} catch {
			inside = false;
		} finally {
			for (const objectId of objects)
				void this.send("Runtime.releaseObject", { objectId }).catch(() => {});
		}
		if (!inside)
			throw refuse(
				`the top node at the press point (${x}, ${y}) is not the armed button or inside it (another node is over it)`,
			);
	}

	async fill(target: Locator, text: string, timeoutMs?: number): Promise<void> {
		const node = await this.find(target, timeoutMs);
		const { object } = await this.send<{ object: { objectId: string } }>("DOM.resolveNode", {
			backendNodeId: node,
		});
		try {
			await this.send("Runtime.callFunctionOn", {
				objectId: object.objectId,
				functionDeclaration:
					"function () { this.focus(); if (typeof this.select === 'function') this.select(); else { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } }",
			});
		} finally {
			void this.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
		}
		if (text) await this.send("Input.insertText", { text });
		else
			await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete" });
	}

	async upload(target: Locator, paths: ReadonlyArray<string>, timeoutMs?: number): Promise<void> {
		const node = await this.find(target, timeoutMs);
		const { node: described } = await this.send<{
			node: { nodeName: string; attributes?: Array<string> };
		}>("DOM.describeNode", { backendNodeId: node });
		const attrs = described.attributes ?? [];
		const isFileInput =
			described.nodeName === "INPUT" &&
			attrs.some((a, i) => a === "type" && attrs[i + 1]?.toLowerCase() === "file");
		if (isFileInput) {
			await this.send("DOM.setFileInputFiles", { files: [...paths], backendNodeId: node });
			return;
		}
		// Anything else opens the page's chooser when pressed: answered here, never shown.
		await this.port.chooser(async () => {
			const { x, y } = await this.middle(node);
			let stop = () => {};
			try {
				await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
				// Heard only from just before the press, after the hover: a chooser opened before it is not this one.
				let pressed = false;
				const opened = new Promise<number>((resolve) => {
					stop = this.port.cdp.on((method, p, session) => {
						if (pressed && session === this.port.session && method === "Page.fileChooserOpened")
							resolve(p.backendNodeId as number);
					});
				});
				await this.press(x, y, () => {
					pressed = true;
				});
				const input = await Promise.race([opened, sleep(timeoutMs ?? WAIT_MS).then(() => null)]);
				if (input === null)
					throw new ActorError(`${describeLocator(target)} opened no file chooser`);
				await this.send("DOM.setFileInputFiles", { files: [...paths], backendNodeId: input });
			} finally {
				stop();
				await this.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
			}
		});
	}

	async waitFor(target: Locator, timeoutMs?: number): Promise<void> {
		await this.find(target, timeoutMs);
	}

	async download(target: Locator, timeoutMs = 5 * 60_000): Promise<Downloaded> {
		return await this.port.download(() => this.click(target), timeoutMs);
	}
}
