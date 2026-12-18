// The browser control engine: what an agent's page tools ask of a tab, answered over the tab's own session on its
// browser's DevTools socket (cdp.ts). The tab registry (tabs.ts) keeps each tab's console, network, frames,
// dialogs and downloads; this engine drives the page:
//
// - `PageControl`, one per attached tab: state, snapshots with refs, actions (click, fill, type, press, select,
//   hover, scroll, drag...), navigation, evaluate, screenshots, raw CDP, browser storage (local, session,
//   IndexedDB, Cache Storage, and cookies when allowed), uploads into file inputs, and the tab's recorder
//   (pageRecorder.ts).
// - `StagedFiles`: files staged for uploads under `<home>/staged/`, from base64 only.
// - `PageControls`, the registry: it hears the tabs' hooks (`attached`, `detached`, `released`) and makes,
//   suspends and ends each tab's control, answers the tab-level reads (console, network and bodies, masked by
//   bodyMask.ts in tabs.ts; frames; dialogs; downloads; DevTools), and applies the policy (browserAdvanced.ts):
//   cookies blocked unless allowed, host file paths refused unless allowed.

import { mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { isRefused, type MaskedBody, type RefusedBody } from "../domain/bodyMask.js";
import {
	BROWSER_LIMITS,
	BrowserError,
	type BrowserErrorCode,
	type ConsoleEntry,
	clip,
	type DialogInfo,
	type DownloadSummary,
	errorText,
	type FrameInfo,
	inspectorUrl,
	isPathInside,
	mimeTypeOf,
	type NetworkEntry,
	type TabSummary,
} from "../domain/browser.js";
import {
	ADVANCED_LIMITS,
	boundedValue,
	CHOOSER_MS,
	COOKIE_REFUSAL,
	type ControlPolicy,
	cdpProblem,
	DEFAULT_POLICY,
	evaluateProblem,
	LOCAL_UPLOAD_REFUSAL,
	type RecordingArgs,
	rangeProblem,
	recordingProblem,
	type StageArgs,
	type StorageReadArgs,
	type StorageWriteArgs,
	stageProblem,
	storageProblem,
	storageScript,
	type UploadArgs,
	uploadProblem,
} from "../domain/browserAdvanced.js";
import { charKey, type KeyStroke, keyEvents, parseKeyCombo } from "../domain/browserKeys.js";
import {
	type ActionArgs,
	type ActResult,
	type Brief,
	type ConsoleArgs,
	makeRef,
	type NavigateArgs,
	type NetworkArgs,
	type Obj,
	PAGE_LIMITS,
	type PageState,
	parseRef,
	type ScreenshotArgs,
	type ScreenshotResult,
	type SnapshotArgs,
	type SnapshotResult,
	type WaitFor,
} from "../domain/browserOps.js";
import { RECORDING_LIMITS, type RecordStatus } from "../domain/browserRecording.js";
import { type AXNode, type FrameTree, outline } from "../domain/browserSnapshot.js";
import { imageSize } from "../domain/localImage.js";
import type { CdpListener, CdpParams, CdpPort } from "./cdp.js";
import { type ChooserLock, chooserLock } from "./pageActor.js";
import { Recorder, RecordingStore } from "./pageRecorder.js";
import { recordingsDir, stagedDir } from "./state.js";
import type { ConsoleQuery, LogRead, NetworkQuery, TabHandle, TabHooks } from "./tabs.js";

/** How long an advanced command (evaluate, raw CDP, storage) may take. */
const ADVANCED_MS = 20_000;

/** Commands the engine and the tab registry stand on: turning them off would blind both. */
const CONTROL_OWN = /^(Page|Network|Runtime|Log)\.disable$/;

/** A world of the engine's own in the page: the page's scripts cannot see or change what it reads. */
const WORLD = "glasstab";

function sleep(ms: number): Promise<void> {
	return new Promise(function wait(done) {
		setTimeout(done, ms);
	});
}

function record(value: unknown): CdpParams {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as CdpParams)
		: {};
}

// The page -----------------------------------------------------------------------------------------------------

/** The page's size in CSS pixels, and device pixels per CSS pixel, where it is scrolled to. */
export interface Viewport {
	width: number;
	height: number;
	scale: number;
	pageX: number;
	pageY: number;
}

/** What the registry knows of a tab and tells its control. */
export interface PageHost {
	cdp: CdpPort;
	/** The tab's own session. */
	session: string;
	/** The tab's main frame: its target id. */
	frameId: string;
	/** The recordings (pageRecorder.ts), and who hears what this tab's recording does. */
	recordings: RecordingStore;
	recordChanged?(status: RecordStatus): void;
	/** Where the tab is and whether it is loading. */
	brief(): Brief;
	/** The dialog the page has open, if any. */
	dialog(): { type: string; message: string } | null;
	/** Addresses of the tabs this one opened since `at`. */
	popupsSince(at: number): Array<string>;
	/** The machine is macOS, where Meta is the shortcut key. */
	mac: boolean;
	/** What the person running GlassTab allowed. */
	policy: ControlPolicy;
	/** The tab's file chooser lock, shared with its plugins' actor (pageActor.ts). */
	chooser: ChooserLock;
}

interface Target {
	frameId: string;
	backend: number;
}

interface Node {
	backend: number;
	objectId: string;
}

interface FrameNode {
	frame: { id: string; url: string; parentId?: string };
	childFrames?: Array<FrameNode>;
}

/** An element as DOM.describeNode gives it: attributes as name, value, name, value... */
interface DescribedNode {
	backendNodeId: number;
	nodeName: string;
	attributes?: Array<string>;
}

function attribute(node: DescribedNode, name: string): string | undefined {
	const attrs = node.attributes ?? [];
	const at = attrs.findIndex(function named(x, i) {
		return i % 2 === 0 && x.toLowerCase() === name;
	});
	return at < 0 ? undefined : attrs[at + 1];
}

function isFileInput(node: DescribedNode): boolean {
	return node.nodeName === "INPUT" && attribute(node, "type")?.toLowerCase() === "file";
}

/** An element by its tag and the attributes that tell it apart: `input type="file" id="docs" accept=".pdf"`. */
function nodeLabel(node: DescribedNode): string {
	const parts = [node.nodeName.toLowerCase()];
	for (const name of ["type", "id", "name", "accept", "aria-label"]) {
		const value = attribute(node, name);
		if (value !== undefined) parts.push(`${name}=${JSON.stringify(value.slice(0, 80))}`);
	}
	return parts.join(" ");
}

export class PageControl {
	readonly runtime: string;
	readonly recorder: Recorder;
	private doc = 1;
	private refs = new Map<number, number>();
	private targets = new Map<number, Target>();
	private nextN = 1;
	private nextGroup = 0;
	private queue: Promise<unknown> = Promise.resolve();
	private attached = true;
	/** An agent's act runs, or ran a moment ago, until then: a recording tags what happens as the agent's. */
	private actingUntil = 0;
	/** Plugin actions running on the page now (`asAgent`). */
	private agentWork = 0;
	private readonly stop: () => void;

	/** `runtime`: names this tab's refs; a new attach of the tab gets a new one, so old refs are stale. */
	constructor(
		private readonly host: PageHost,
		runtime: string,
	) {
		this.runtime = runtime;
		const control = this;
		this.recorder = new Recorder(host.recordings, {
			send(method, params = {}) {
				return control.send(method, params);
			},
			frameId: host.frameId,
			url() {
				return host.brief().url;
			},
			title() {
				return host.brief().title;
			},
			acting() {
				return control.agentWork > 0 || Date.now() < control.actingUntil;
			},
			requestId(requestId, hop) {
				return hop === 0 ? requestId : `${requestId}:${hop}`;
			},
			screenshot() {
				return control.shot(RECORDING_LIMITS.shotWidth, 60);
			},
			changed(status) {
				host.recordChanged?.(status);
			},
			fail(message): never {
				throw new BrowserError("invalid", message);
			},
		});
		this.stop = host.cdp.on(function heard(method, params, session) {
			if (session !== host.session) return;
			control.recorder.event(method, params);
			control.event(method, params);
		});
	}

	/** The tab is gone: a recording of it ends as "page closed", saved once the promise resolves. */
	dispose(): Promise<void> {
		this.stop();
		return this.recorder.closed();
	}

	/** The daemon lets go of the tab, which carries on in Chrome: a recording of it is cut short and saved. */
	release(): Promise<void> {
		this.stop();
		return this.recorder.suspend();
	}

	/** The debugger let go of the tab: nothing is driven until it is back. */
	detached(): void {
		this.attached = false;
	}

	get isAttached(): boolean {
		return this.attached;
	}

	private send<T = CdpParams>(method: string, params: object = {}, timeoutMs?: number): Promise<T> {
		if (!this.attached)
			return Promise.reject(new BrowserError("detached", "the tab's debugger is not attached"));
		return this.host.cdp.send<T>(method, params, this.host.session, timeoutMs);
	}

	private event(method: string, p: CdpParams): void {
		if (method !== "Page.frameNavigated") return;
		const frame = record(p.frame);
		if (typeof frame.parentId !== "string") {
			// A new document in the main frame: every ref from the last one is stale.
			this.doc++;
			this.refs.clear();
			this.targets.clear();
			this.nextN = 1;
			return;
		}
		for (const [n, t] of this.targets)
			if (t.frameId === frame.id) {
				this.targets.delete(n);
				this.refs.delete(t.backend);
			}
	}

	// Reading the page ---------------------------------------------------------------------------------------------

	/** Run `expression` in a world of its own: the page's scripts cannot see or change what it reads. */
	private async isolated<T>(expression: string): Promise<T> {
		const { executionContextId } = await this.send<{ executionContextId: number }>(
			"Page.createIsolatedWorld",
			{ frameId: this.host.frameId, worldName: WORLD, grantUniveralAccess: false },
		);
		const r = await this.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
			"Runtime.evaluate",
			{ expression, contextId: executionContextId, returnByValue: true, awaitPromise: true },
		);
		if (r.exceptionDetails) throw new BrowserError("failed", r.exceptionDetails.text);
		return r.result.value as T;
	}

	/** The visible part of the page, in CSS pixels, and device pixels per CSS pixel. */
	async viewport(): Promise<Viewport> {
		const m = await this.send<{
			cssVisualViewport?: {
				pageX: number;
				pageY: number;
				clientWidth: number;
				clientHeight: number;
			};
			visualViewport?: { clientWidth: number };
		}>("Page.getLayoutMetrics").catch(() => null);
		const css = m?.cssVisualViewport;
		if (!css) return { width: 1280, height: 800, scale: 1, pageX: 0, pageY: 0 };
		const device = m?.visualViewport?.clientWidth ?? css.clientWidth;
		const scale = css.clientWidth > 0 ? device / css.clientWidth : 1;
		return {
			width: css.clientWidth,
			height: css.clientHeight,
			scale: Number.isFinite(scale) && scale > 0 ? Math.round(scale * 1000) / 1000 : 1,
			pageX: css.pageX,
			pageY: css.pageY,
		};
	}

	async state(): Promise<PageState> {
		const brief = this.host.brief();
		const history = await this.send<{ currentIndex: number; entries: Array<unknown> }>(
			"Page.getNavigationHistory",
		).catch(() => ({ currentIndex: 0, entries: [] as Array<unknown> }));
		const v = await this.viewport();
		const visible = this.host.dialog()
			? false
			: await this.isolated<string>("document.visibilityState").then(
					(s) => s === "visible",
					() => false,
				);
		return {
			runtime: this.runtime,
			url: brief.url,
			title: brief.title,
			loading: brief.loading,
			canGoBack: history.currentIndex > 0,
			canGoForward: history.currentIndex < history.entries.length - 1,
			viewport: { width: v.width, height: v.height, deviceScaleFactor: v.scale },
			debugger: this.attached ? "attached" : "detached",
			visible,
		};
	}

	private refFor(frameId: string, backend: number): string {
		let n = this.refs.get(backend);
		if (n === undefined) {
			n = this.nextN++;
			this.refs.set(backend, n);
			this.targets.set(n, { frameId, backend });
		}
		return makeRef(this.runtime, this.doc, n);
	}

	private resolve(ref: string): Target {
		const parsed = parseRef(ref);
		if (!parsed) throw new BrowserError("invalid", `not a ref: ${ref}`);
		if (parsed.runtime !== this.runtime)
			throw new BrowserError(
				"stale-ref",
				"that ref is from another attach of this tab; take a new snapshot",
			);
		if (parsed.doc !== this.doc)
			throw new BrowserError(
				"stale-ref",
				"the page has navigated since that snapshot; take a new one",
			);
		const target = this.targets.get(parsed.n);
		if (!target)
			throw new BrowserError(
				"stale-ref",
				"that element's frame has changed since the snapshot; take a new one",
			);
		return target;
	}

	async snapshot(args: SnapshotArgs = {}): Promise<SnapshotResult> {
		// The page's own code is stopped while a dialog waits: its tree cannot be read until it is answered.
		this.guard();
		const state = await this.state();
		const { frameTree } = await this.send<{ frameTree: FrameNode }>("Page.getFrameTree");
		const frames: Array<FrameTree> = [];
		const control = this;
		async function read(frameId: string, url: string | undefined, own: boolean): Promise<void> {
			function ref(backend: number): string {
				return control.refFor(frameId, backend);
			}
			try {
				const { nodes } = await control.send<{ nodes: Array<AXNode> }>(
					"Accessibility.getFullAXTree",
					own ? { frameId } : {},
				);
				frames.push({ ...(url !== undefined ? { url } : {}), nodes, ref });
			} catch (error) {
				frames.push({
					...(url !== undefined ? { url } : {}),
					nodes: null,
					error: errorText(error),
					ref,
				});
			}
		}
		async function walk(tree: FrameNode): Promise<void> {
			for (const child of tree.childFrames ?? []) {
				await read(child.frame.id, child.frame.url, true);
				await walk(child);
			}
		}
		await read(frameTree.frame.id, undefined, false);
		await walk(frameTree);
		// A field's value is shown only once it is known not to be a password.
		const secrets = new Set<number>();
		let checked = 0;
		for (const frame of frames)
			for (const node of frame.nodes ?? []) {
				if (node.backendDOMNodeId === undefined || !node.value?.value) continue;
				if (++checked > 64) {
					secrets.add(node.backendDOMNodeId);
					continue;
				}
				const described = await this.send<{ node: DescribedNode }>("DOM.describeNode", {
					backendNodeId: node.backendDOMNodeId,
				}).catch(() => null);
				const type = described ? attribute(described.node, "type")?.toLowerCase() : undefined;
				const autocomplete = described ? (attribute(described.node, "autocomplete") ?? "") : "";
				if (
					!described ||
					type === "password" ||
					/cc-|one-time-code|current-password|new-password/.test(autocomplete)
				)
					secrets.add(node.backendDOMNodeId);
			}
		const out = outline(
			frames.map(function withSecrets(f) {
				return {
					...f,
					secret(b: number) {
						return secrets.has(b);
					},
				};
			}),
			args.maxLength ?? PAGE_LIMITS.snapshotDefault,
		);
		return {
			state,
			snapshot: out.text,
			truncated: out.truncated,
			omitted: out.omitted,
			uninspected: out.uninspected,
		};
	}

	async screenshot(args: ScreenshotArgs = {}): Promise<ScreenshotResult> {
		const state = await this.state();
		const format = args.format === "png" ? "png" : "jpeg";
		const max = args.maxWidth ?? PAGE_LIMITS.screenshotWidth;
		const v = await this.viewport();
		// The image is the viewport at the device's pixel ratio; scaled down so its longest side fits `max`.
		const longest = Math.max(v.width, v.height);
		const full = longest * v.scale;
		const shot = await this.send<{ data: string }>("Page.captureScreenshot", {
			format,
			...(format === "jpeg" ? { quality: 70 } : {}),
			clip: {
				x: v.pageX,
				y: v.pageY,
				width: v.width,
				height: v.height,
				scale: full > max ? max / longest / v.scale : 1,
			},
		});
		const size = imageSize(Buffer.from(shot.data, "base64")) ?? { width: 0, height: 0 };
		return {
			state,
			mimeType: format === "png" ? "image/png" : "image/jpeg",
			data: size.width === 0 ? "" : shot.data,
			width: size.width,
			height: size.height,
			scale: v.width ? Math.round((size.width / v.width) * 1000) / 1000 : 0,
			blank: size.width === 0,
		};
	}

	/** The viewport as a JPEG at most `max` pixels on its longest side: a recording's picture after a step. */
	private async shot(max: number, quality: number): Promise<Buffer> {
		const v = await this.viewport();
		const longest = Math.max(v.width, v.height);
		const { data } = await this.send<{ data: string }>("Page.captureScreenshot", {
			format: "jpeg",
			quality,
			clip: {
				x: v.pageX,
				y: v.pageY,
				width: v.width,
				height: v.height,
				scale: longest * v.scale > max ? max / longest / v.scale : 1,
			},
		});
		return Buffer.from(data, "base64");
	}

	// Acting -------------------------------------------------------------------------------------------------------

	/** One act at a time per tab: the next waits for the last to finish. */
	private serial<T>(work: () => Promise<T>): Promise<T> {
		const run = this.queue.then(work, work);
		this.queue = run.catch(() => {});
		return run;
	}

	/** Wait for the tab's main frame to move, or give up after `ms`. True: it moved. */
	private moves(ms: number): Promise<boolean> {
		const host = this.host;
		return new Promise(function waiting(resolve) {
			const stop = host.cdp.on(function heard(method, p, session) {
				if (session !== host.session) return;
				if (method === "Page.frameNavigated" && typeof record(p.frame).parentId !== "string")
					done(true);
				if (method === "Page.navigatedWithinDocument") done(true);
			});
			const timer = setTimeout(done, ms, false);
			function done(moved: boolean): void {
				clearTimeout(timer);
				stop();
				resolve(moved);
			}
		});
	}

	private async outcome(
		before: Brief,
		started: number,
		args: { waitFor?: WaitFor; snapshot?: boolean },
		warnings: Array<string>,
	): Promise<ActResult> {
		const result: ActResult = { outcome: "done", before, after: before, popups: [], warnings };
		if (args.waitFor) result.waited = await this.waitFor(args.waitFor);
		else await sleep(150);
		result.after = this.host.brief();
		result.popups = this.host.popupsSince(started);
		const dialog = this.host.dialog();
		if (dialog) result.dialog = { ...dialog };
		if (args.snapshot && !dialog) result.snapshot = await this.snapshot({});
		return result;
	}

	private async waitFor(w: WaitFor): Promise<{ met: boolean; ms: number; unmet: Array<string> }> {
		const start = Date.now();
		const timeout = w.timeoutMs ?? PAGE_LIMITS.waitDefaultMs;
		for (;;) {
			const unmet: Array<string> = [];
			const brief = this.host.brief();
			if (w.load && brief.loading) unmet.push("load");
			if (w.url !== undefined && !brief.url.includes(w.url)) unmet.push("url");
			if (w.text !== undefined || w.textGone !== undefined) {
				const body = await this.isolated<string>(
					"document.body ? document.body.innerText : ''",
				).catch(() => "");
				if (w.text !== undefined && !body.includes(w.text)) unmet.push("text");
				if (w.textGone !== undefined && body.includes(w.textGone)) unmet.push("textGone");
			}
			if (w.ref !== undefined) {
				const ref = w.ref;
				const found = await this.grouped((group) => this.node(ref, group)).then(
					() => true,
					() => false,
				);
				if (!found) unmet.push("ref");
			}
			const ms = Date.now() - start;
			if (unmet.length === 0) return { met: true, ms, unmet };
			if (ms >= timeout || this.host.dialog()) return { met: false, ms, unmet };
			await sleep(100);
		}
	}

	/** The element `ref` names, as a remote object in `group`: whoever asks releases the group when done. */
	private async node(ref: string, group: string): Promise<Node> {
		const target = this.resolve(ref);
		const resolved = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", {
			backendNodeId: target.backend,
			objectGroup: group,
		}).catch(() => null);
		const objectId = resolved?.object.objectId;
		if (!objectId)
			throw new BrowserError(
				"no-element",
				"that element is gone from the page; take a new snapshot",
			);
		return { backend: target.backend, objectId };
	}

	/** `work` with an object group of its own for the remote objects it makes, released however it ends. */
	private async grouped<T>(work: (group: string) => Promise<T>): Promise<T> {
		const group = `${this.runtime}-op-${++this.nextGroup}`;
		try {
			return await work(group);
		} finally {
			// Not waited for: a dialog the work opened holds the page's runtime, and the release with it.
			void this.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
		}
	}

	private async call<T>(
		target: { objectId: string },
		fn: string,
		args: Array<unknown> = [],
	): Promise<T> {
		const r = await this.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
			"Runtime.callFunctionOn",
			{
				objectId: target.objectId,
				functionDeclaration: fn,
				arguments: args.map(function asArg(value) {
					return { value };
				}),
				returnByValue: true,
				awaitPromise: true,
			},
		);
		if (r.exceptionDetails) throw new BrowserError("failed", r.exceptionDetails.text);
		return r.result.value as T;
	}

	private async point(
		ref: string,
		warnings: Array<string>,
		group: string,
	): Promise<{ x: number; y: number; target: Node }> {
		const target = await this.node(ref, group);
		await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: target.backend }).catch(
			() => {},
		);
		const quads = await this.send<{ quads: Array<Array<number>> }>("DOM.getContentQuads", {
			backendNodeId: target.backend,
		}).catch(() => ({ quads: [] as Array<Array<number>> }));
		const quad = quads.quads[0];
		if (!quad)
			throw new BrowserError("no-element", "that element has no box on screen (hidden or empty)");
		const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0, x4 = 0, y4 = 0] = quad;
		const x = (x1 + x2 + x3 + x4) / 4;
		const y = (y1 + y2 + y3 + y4) / 4;
		const covered = await this.call<string | null>(target, COVERED_BY, [x, y]).catch(() => null);
		if (covered) warnings.push(`the element was covered by ${covered} where it was clicked`);
		return { x, y, target };
	}

	/**
	 * A person's input, as Chrome takes it. Chrome answers an input only once the page has handled it, and a page
	 * that opens a dialog in its handler has not until the dialog is answered: the dialog opening is the answer.
	 */
	private input(method: string, params: object): Promise<boolean> {
		const sent = this.send(method, params);
		const host = this.host;
		let stop = function none(): void {};
		const opened = new Promise<boolean>(function waiting(resolve) {
			stop = host.cdp.on(function heard(event, _p, session) {
				if (session === host.session && event === "Page.javascriptDialogOpening") resolve(true);
			});
		});
		return Promise.race([sent.then(() => false), opened]).finally(function cleanUp() {
			stop();
			// Answered after the dialog, or never: nobody waits on it any more.
			sent.catch(() => {});
		});
	}

	private mouse(type: string, x: number, y: number, extra: object = {}): Promise<boolean> {
		return this.input("Input.dispatchMouseEvent", { type, x, y, button: "none", ...extra });
	}

	/** A press and release (twice for a double click). A dialog the press opens ends it: the page waits on it. */
	private async click(
		x: number,
		y: number,
		button: "left" | "right",
		count: number,
		pressing: () => void = () => {},
	): Promise<void> {
		if (await this.mouse("mouseMoved", x, y)) return;
		await sleep(50);
		pressing();
		for (let n = 1; n <= count; n++) {
			if (this.host.dialog()) return;
			if (
				await this.mouse("mousePressed", x, y, {
					button,
					clickCount: n,
					buttons: button === "left" ? 1 : 2,
				})
			)
				return;
			if (await this.mouse("mouseReleased", x, y, { button, clickCount: n })) return;
		}
	}

	private async key(stroke: KeyStroke): Promise<void> {
		for (const params of keyEvents(stroke)) {
			if (this.host.dialog()) return;
			if (await this.input("Input.dispatchKeyEvent", params)) return;
		}
	}

	private async typeText(text: string): Promise<void> {
		for (const ch of text) {
			const def = charKey(ch);
			if (!def || ch === "\n") {
				await this.input("Input.insertText", { text: ch });
				continue;
			}
			const upper = ch !== ch.toLowerCase();
			await this.key({ ...def, key: ch, text: ch, modifiers: upper ? 8 : 0 });
		}
	}

	private async focus(target: { backend: number }): Promise<void> {
		await this.send("DOM.focus", { backendNodeId: target.backend }).catch(() => {
			throw new BrowserError("no-element", "that element cannot take focus");
		});
	}

	private async inView(x: number, y: number): Promise<void> {
		const { width, height } = await this.viewport();
		if (x >= width || y >= height)
			throw new BrowserError(
				"invalid",
				`(${x}, ${y}) is outside the ${width}x${height} viewport; scroll first`,
			);
	}

	private guard(): void {
		const dialog = this.host.dialog();
		if (dialog)
			throw new BrowserError(
				"busy",
				`a ${dialog.type} dialog is open ("${clip(dialog.message, 200)}"): the page waits until it is answered (answer_browser_dialog)`,
			);
	}

	/**
	 * Work done for an agent outside the act queue (a plugin action driving the page with input events): what
	 * happens while it runs, and a second after, is the agent's in a recording.
	 */
	async asAgent<T>(work: () => Promise<T>): Promise<T> {
		this.agentWork++;
		try {
			return await work();
		} finally {
			this.agentWork--;
			this.actingUntil = Math.max(this.actingUntil, Date.now() + 1000);
		}
	}

	/** An agent's act, one at a time; what happens while it runs (and a second after) is the agent's. */
	private act<T>(work: () => Promise<T>): Promise<T> {
		return this.serial(async () => {
			this.actingUntil = Number.POSITIVE_INFINITY;
			try {
				return await work();
			} finally {
				this.actingUntil = Date.now() + 1000;
			}
		});
	}

	navigate(args: NavigateArgs): Promise<ActResult> {
		return this.act(async () => {
			this.guard();
			const before = this.host.brief();
			const started = Date.now();
			const warnings: Array<string> = [];
			const moved = this.moves(10_000);
			switch (args.to) {
				case "url": {
					const r = await this.send<{ errorText?: string }>("Page.navigate", { url: args.url });
					if (r.errorText && r.errorText !== "net::ERR_ABORTED")
						warnings.push(`the load failed: ${r.errorText}`);
					break;
				}
				case "back":
				case "forward": {
					const h = await this.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
						"Page.getNavigationHistory",
					);
					const entry = h.entries[h.currentIndex + (args.to === "back" ? -1 : 1)];
					if (!entry) throw new BrowserError("invalid", `there is nothing to go ${args.to} to`);
					await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
					break;
				}
				case "reload":
					await this.send("Page.reload", {});
					break;
				case "stop":
					await this.send("Page.stopLoading", {});
					return this.outcome(before, started, args, warnings);
			}
			if (!(await moved)) warnings.push("the page did not start navigating within 10 s");
			return this.outcome(before, started, args, warnings);
		});
	}

	action(args: ActionArgs): Promise<ActResult> {
		return this.act(() =>
			this.grouped(async (group) => {
				this.guard();
				const before = this.host.brief();
				const started = Date.now();
				const warnings: Array<string> = [];
				const at = async (
					ref: string | undefined,
					x: number | undefined,
					y: number | undefined,
				): Promise<{ x: number; y: number; target: Node | null }> => {
					if (ref !== undefined) return this.point(ref, warnings, group);
					await this.inView(x ?? 0, y ?? 0);
					return { x: x ?? 0, y: y ?? 0, target: null };
				};
				switch (args.action) {
					case "click":
					case "dblclick":
					case "rightclick": {
						const p = await at(args.ref, args.x, args.y);
						await this.click(
							p.x,
							p.y,
							args.action === "rightclick" ? "right" : "left",
							args.action === "dblclick" ? 2 : 1,
						);
						break;
					}
					case "hover": {
						const p = await at(args.ref, args.x, args.y);
						await this.mouse("mouseMoved", p.x, p.y);
						break;
					}
					case "fill": {
						const target = await this.node(args.ref as string, group);
						await this.focus(target);
						const ok = await this.call<boolean>(target, SELECT_CONTENTS);
						if (!ok)
							throw new BrowserError(
								"invalid",
								"fill needs a text field or an editable element; use type for others",
							);
						const text = args.text ?? "";
						if (text === "")
							await this.key({ modifiers: 0, key: "Backspace", code: "Backspace", keyCode: 8 });
						else await this.input("Input.insertText", { text });
						const now = await this.call<string | null>(target, READ_VALUE);
						if (now !== text)
							warnings.push(
								"the field's text is not exactly what was filled (the page may have changed it)",
							);
						break;
					}
					case "type": {
						if (args.ref !== undefined) await this.focus(await this.node(args.ref, group));
						await this.typeText(args.text ?? "");
						break;
					}
					case "press": {
						const stroke = parseKeyCombo(args.key ?? "", this.host.mac);
						if ("error" in stroke) throw new BrowserError("invalid", stroke.error);
						if (args.ref !== undefined) await this.focus(await this.node(args.ref, group));
						await this.key(stroke);
						break;
					}
					case "select": {
						const target = await this.node(args.ref as string, group);
						const picked = await this.call<{ error?: string; selected?: Array<string> }>(
							target,
							SELECT_OPTIONS,
							[args.values],
						);
						if (picked.error) throw new BrowserError("invalid", picked.error);
						break;
					}
					case "check":
					case "uncheck": {
						const want = args.action === "check";
						const target = await this.node(args.ref as string, group);
						const read = () => this.call<boolean | null>(target, READ_CHECKED);
						const was = await read();
						if (was === null) throw new BrowserError("invalid", "not a checkbox, radio or switch");
						if (was === want) {
							warnings.push(
								`it was already ${want ? "checked" : "unchecked"}; nothing was clicked`,
							);
							break;
						}
						const p = await this.point(args.ref as string, warnings, group);
						await this.click(p.x, p.y, "left", 1);
						if ((await read()) !== want)
							warnings.push(`clicking did not leave it ${want ? "checked" : "unchecked"}`);
						break;
					}
					case "scroll": {
						let p: { x: number; y: number };
						if (args.ref !== undefined || args.x !== undefined)
							p = await at(args.ref, args.x, args.y);
						else {
							const v = await this.viewport();
							p = { x: v.width / 2, y: v.height / 2 };
						}
						await this.mouse("mouseWheel", p.x, p.y, {
							deltaX: args.deltaX ?? 0,
							deltaY: args.deltaY ?? 0,
						});
						break;
					}
					case "drag": {
						const from = await at(args.ref, args.x, args.y);
						const to = await at(args.toRef, args.toX, args.toY);
						if (from.target) {
							const draggable = await this.call<boolean>(
								from.target,
								"function () { return this.draggable === true }",
							).catch(() => false);
							if (draggable)
								warnings.push(
									"the element is draggable=true: HTML drag and drop events may not fire for a mouse drag",
								);
						}
						await this.mouse("mouseMoved", from.x, from.y);
						await this.mouse("mousePressed", from.x, from.y, {
							button: "left",
							clickCount: 1,
							buttons: 1,
						});
						for (let i = 1; i <= 8; i++)
							await this.mouse(
								"mouseMoved",
								from.x + ((to.x - from.x) * i) / 8,
								from.y + ((to.y - from.y) * i) / 8,
								{ button: "left", buttons: 1 },
							);
						await this.mouse("mouseReleased", to.x, to.y, { button: "left", clickCount: 1 });
						break;
					}
				}
				return this.outcome(before, started, args, warnings);
			}),
		);
	}

	// Advanced -----------------------------------------------------------------------------------------------------

	/** In the page's own world: the page's scripts and globals are there. Bounded before it is answered. */
	async evaluate(expression: string, awaitPromise = true): Promise<Obj> {
		const problem = evaluateProblem({ expression, awaitPromise });
		if (problem) throw new BrowserError("invalid", problem);
		const r = await this.send<{
			result?: { value?: unknown; unserializableValue?: string; description?: string };
			exceptionDetails?: Obj;
		}>(
			"Runtime.evaluate",
			{ expression, awaitPromise, returnByValue: true, userGesture: true },
			ADVANCED_MS,
		);
		if (r.exceptionDetails) {
			const exception = record(r.exceptionDetails.exception);
			return {
				exception: clip(
					String(exception.description ?? r.exceptionDetails.text ?? "the expression threw"),
					4000,
				),
				truncated: false,
			};
		}
		return boundedValue(r.result?.value ?? r.result?.unserializableValue ?? r.result?.description);
	}

	/**
	 * A protocol command on this tab's own session, as the policy allows (`cdpProblem`): cookie commands only with
	 * `--allow-cookies`, nothing that reaches past the tab, and not the commands the engine stands on.
	 */
	async cdp(method: string, params?: Obj): Promise<Obj> {
		const problem = cdpProblem(method, params, this.host.policy);
		if (problem)
			throw new BrowserError(problem === COOKIE_REFUSAL ? "refused" : "invalid", problem);
		if (CONTROL_OWN.test(method))
			throw new BrowserError(
				"invalid",
				`${method} would cut the tab's control off from the page, which the other tools need`,
			);
		if (method === "Page.setInterceptFileChooserDialog")
			throw new BrowserError(
				"invalid",
				"Page.setInterceptFileChooserDialog would leave the tab's file chooser held for no one; upload_browser_files with the upload button's ref intercepts it for its own click",
			);
		const answer = await this.send<Obj>(method, params ?? {}, ADVANCED_MS);
		return boundedValue(answer);
	}

	/** The page's origin, for storage: http(s) only. */
	private origin(): URL {
		const url = URL.parse(this.host.brief().url);
		if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
			throw new BrowserError("invalid", "browser storage needs an http(s) page");
		return url;
	}

	/** Reads the page origin's storage: local, session, IndexedDB, Cache Storage, or cookies when allowed. */
	async readStorage(args: StorageReadArgs): Promise<Obj> {
		return this.storage(args, false);
	}

	/** Changes the page origin's storage: set, delete or clear. */
	async writeStorage(args: StorageWriteArgs): Promise<Obj> {
		return this.serial(() => this.storage(args, true));
	}

	private async storage(args: StorageReadArgs | StorageWriteArgs, write: boolean): Promise<Obj> {
		const problem = storageProblem(args, write, this.host.policy);
		if (problem)
			throw new BrowserError(problem === COOKIE_REFUSAL ? "refused" : "invalid", problem);
		const url = this.origin();
		if (args.store === "cookies") return this.cookies(args, write, url);
		const r = await this.send<{
			result?: { value?: unknown };
			exceptionDetails?: { text?: string; exception?: { description?: string } };
		}>(
			"Runtime.evaluate",
			{ expression: storageScript(args, write), awaitPromise: true, returnByValue: true },
			ADVANCED_MS,
		);
		if (r.exceptionDetails)
			throw new BrowserError(
				"failed",
				`the ${args.store} storage call failed: ${clip(
					r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "it threw",
					500,
				)}`,
			);
		return { origin: url.origin, store: args.store, ...boundedValue(r.result?.value) };
	}

	/** The page's cookies, HttpOnly ones too, bound to its URL. Only when the policy allows cookies. */
	private async cookies(
		args: StorageReadArgs | StorageWriteArgs,
		write: boolean,
		url: URL,
	): Promise<Obj> {
		if (!this.host.policy.allowCookies) throw new BrowserError("refused", COOKIE_REFUSAL);
		const { cookies } = await this.send<{
			cookies: Array<{ name: string; domain: string; path: string }>;
		}>("Network.getCookies", { urls: [url.href] }, ADVANCED_MS);
		if (!write) {
			const shown = args.key === undefined ? cookies : cookies.filter((c) => c.name === args.key);
			return { origin: url.origin, store: "cookies", ...boundedValue(shown) };
		}
		const a = args as StorageWriteArgs;
		if (a.operation === "set") {
			const cookie = a.cookie;
			if (!cookie) throw new BrowserError("invalid", "set needs cookie: { name, value }");
			const { success } = await this.send<{ success?: boolean }>(
				"Network.setCookie",
				{
					url: url.href,
					name: cookie.name,
					value: cookie.value,
					...(cookie.path !== undefined ? { path: cookie.path } : {}),
					...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
					...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
					...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
					...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
				},
				ADVANCED_MS,
			);
			if (success === false) throw new BrowserError("failed", "the browser refused that cookie");
		} else {
			for (const c of cookies)
				if (a.operation === "clear" || c.name === a.key)
					await this.send(
						"Network.deleteCookies",
						{ name: c.name, domain: c.domain, path: c.path },
						ADVANCED_MS,
					);
		}
		return { origin: url.origin, store: "cookies", changed: true };
	}

	/**
	 * Files given to a file input: a ref (a file input, or a button that opens the page's chooser) or a CSS selector
	 * for a file input in the main document. `paths` are on this machine already, checked by the registry. Returns
	 * warnings, as a click by an action has them.
	 */
	upload(
		target: { ref: string } | { selector: string; nth?: number },
		paths: ReadonlyArray<string>,
	): Promise<{ uploaded: number; warnings: Array<string> }> {
		return this.asAgent(async () => {
			const input =
				"selector" in target
					? await this.selected(target.selector, target.nth)
					: await this.uploadRef(target.ref);
			if (input !== null) {
				await this.send("DOM.setFileInputFiles", { files: [...paths], backendNodeId: input });
				return { uploaded: paths.length, warnings: [] };
			}
			const warnings = await this.choose((target as { ref: string }).ref, paths);
			return { uploaded: paths.length, warnings };
		});
	}

	/** A ref's element: a file input is filled as it is (its backend id); anything else is pressed (null). */
	private async uploadRef(ref: string): Promise<number | null> {
		const target = this.resolve(ref);
		const { node } = await this.send<{ node: DescribedNode }>("DOM.describeNode", {
			backendNodeId: target.backend,
		});
		return isFileInput(node) ? target.backend : null;
	}

	/**
	 * The file input a CSS selector names in the main document: the one match, or the `nth` (0-based). No match, more
	 * than one without `nth`, `nth` past the end, or a match that is not a file input fails, naming what matched.
	 */
	private async selected(selector: string, nth: number | undefined): Promise<number> {
		const { root } = await this.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
		const { nodeIds } = await this.send<{ nodeIds: Array<number> }>("DOM.querySelectorAll", {
			nodeId: root.nodeId,
			selector,
		}).catch((error: unknown) => {
			if (error instanceof Error && error.message.includes("DOM Error while querying"))
				throw new BrowserError(
					"invalid",
					`${JSON.stringify(selector)} is not a valid CSS selector`,
				);
			throw error;
		});
		const named = JSON.stringify(selector);
		if (nodeIds.length === 0)
			throw new BrowserError("no-element", `${named} matches no element in the main document`);
		if (nth === undefined && nodeIds.length > 1)
			throw new BrowserError(
				"invalid",
				`${named} matches ${nodeIds.length} elements; pass nth (0-based) to pick one: ${await this.matches(nodeIds)}`,
			);
		const at = nth ?? 0;
		const chosen = nodeIds[at];
		if (chosen === undefined)
			throw new BrowserError(
				"invalid",
				`nth ${at} is past the end: ${named} matches ${nodeIds.length} element${nodeIds.length === 1 ? "" : "s"}`,
			);
		const { node } = await this.send<{ node: DescribedNode }>("DOM.describeNode", {
			nodeId: chosen,
		});
		if (!isFileInput(node))
			throw new BrowserError(
				"invalid",
				`${named} match ${at} is not a file input: ${nodeLabel(node)}`,
			);
		return node.backendNodeId;
	}

	/** The selector's matches, each by its index and identifying attributes, the first 20. */
	private async matches(nodeIds: ReadonlyArray<number>): Promise<string> {
		const shown: Array<string> = [];
		for (const [i, nodeId] of nodeIds.slice(0, 20).entries()) {
			const described = await this.send<{ node: DescribedNode }>("DOM.describeNode", {
				nodeId,
			}).catch(() => null);
			shown.push(`[${i}] ${described ? nodeLabel(described.node) : "(gone)"}`);
		}
		if (nodeIds.length > 20) shown.push(`and ${nodeIds.length - 20} more`);
		return shown.join("; ");
	}

	/**
	 * The ref pressed, the file chooser it opens answered here with `files`, never shown. Interception is on only
	 * while this runs, and off again however it ends; it runs holding the tab's chooser lock.
	 */
	private choose(ref: string, files: ReadonlyArray<string>): Promise<Array<string>> {
		const host = this.host;
		return this.grouped((group) =>
			host.chooser(async () => {
				this.guard();
				const warnings: Array<string> = [];
				const { x, y } = await this.point(ref, warnings, group);
				type Opened = { input?: number; dialog?: { type: string; message: string } } | null;
				let stop = function none(): void {};
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
					// Heard only from just before the press: a chooser opened before it is not this one.
					let pressed = false;
					const opened = new Promise<Opened>(function waiting(settle) {
						stop = host.cdp.on(function heard(method, p, session) {
							if (session !== host.session) return;
							if (method === "Page.fileChooserOpened" && pressed)
								settle(typeof p.backendNodeId === "number" ? { input: p.backendNodeId } : {});
							if (method === "Page.javascriptDialogOpening")
								settle({ dialog: { type: String(p.type), message: String(p.message) } });
						});
					});
					await this.click(x, y, "left", 1, () => {
						pressed = true;
					});
					const got = await Promise.race([
						opened,
						new Promise<null>(function giveUp(resolve) {
							timer = setTimeout(resolve, CHOOSER_MS, null);
						}),
					]);
					const also = warnings.length ? ` (${warnings.join("; ")})` : "";
					if (got?.dialog)
						throw new BrowserError(
							"busy",
							`the click opened a ${got.dialog.type} dialog, not a file chooser: answer it (answer_browser_dialog)${also}`,
						);
					if (!got)
						throw new BrowserError(
							"timeout",
							`the click opened no file chooser within ${CHOOSER_MS / 1000} s${also}. For a hidden file input, pass its CSS selector. Staged fileIds are kept for another try`,
						);
					if (got.input === undefined)
						throw new BrowserError(
							"unsupported",
							"the page opened a file chooser that no file input owns (the File System Access API); it cannot be given files",
						);
					await this.send("DOM.setFileInputFiles", { files: [...files], backendNodeId: got.input });
					return warnings;
				} finally {
					clearTimeout(timer);
					stop();
					await this.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
				}
			}),
		);
	}

	/** A recording call on this tab's recorder (pageRecorder.ts). */
	recording(args: RecordingArgs): Promise<Obj> {
		const problem = recordingProblem(args);
		if (problem) throw new BrowserError("invalid", problem);
		return this.recorder.call(args);
	}
}

const COVERED_BY = `function (x, y) {
	const at = document.elementFromPoint(x, y);
	if (!at || at === this || this.contains(at) || at.contains(this)) return null;
	const name = (at.getAttribute("aria-label") || at.textContent || "").trim().slice(0, 60);
	return at.tagName.toLowerCase() + (name ? ' "' + name + '"' : "");
}`;

const SELECT_CONTENTS = `function () {
	if (typeof this.select === "function" && "value" in this) { this.select(); return true; }
	if (this.isContentEditable) {
		const range = document.createRange();
		range.selectNodeContents(this);
		const sel = getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		return true;
	}
	return false;
}`;

const READ_VALUE = "function () { return 'value' in this ? String(this.value) : this.innerText }";

const SELECT_OPTIONS = `function (values) {
	if (this.tagName !== "SELECT") return { error: "not a <select>; click its options instead" };
	let hits = [...this.options].filter((o) => values.includes(o.value) || values.includes(o.label.trim()));
	if (!hits.length) return { error: "no option matches " + values.join(", ") };
	if (!this.multiple) hits = hits.slice(0, 1);
	for (const o of this.options) o.selected = hits.includes(o);
	this.dispatchEvent(new Event("input", { bubbles: true }));
	this.dispatchEvent(new Event("change", { bubbles: true }));
	return { selected: hits.map((o) => o.label.trim() || o.value) };
}`;

const READ_CHECKED = `function () {
	if ("checked" in this) return this.checked;
	const a = this.getAttribute("aria-checked");
	return a === null ? null : a === "true";
}`;

// Staged files -------------------------------------------------------------------------------------------------

interface StagedFile {
	name: string;
	path: string;
	bytes: number;
}

/**
 * Files staged for uploads, under `<home>/staged/`, each in a folder of its own so the page sees its own name.
 * Only bytes sent over the wire land here (stage_browser_file and inline upload files); a host path never does.
 * The folder is emptied when the registry starts: a staged file lives as long as the daemon.
 */
export class StagedFiles {
	private readonly files = new Map<string, StagedFile>();
	/** Taken by keep_image, till it keeps them or gives them back. */
	private readonly taken = new Map<string, StagedFile>();
	private bytes = 0;
	private count = 0;
	private nextId = 0;
	/** Staging goes one piece at a time: two pieces appended at once would both pass the offset check. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(readonly dir: string) {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}

	private serial<T>(work: () => Promise<T>): Promise<T> {
		const run = this.queue.then(work, work);
		this.queue = run.catch(() => {});
		return run;
	}

	private async place(name: string, data: Buffer): Promise<string> {
		if (this.count >= ADVANCED_LIMITS.stagedFiles)
			throw new BrowserError(
				"invalid",
				`at most ${ADVANCED_LIMITS.stagedFiles} files are staged at once; restart GlassTab to clear them`,
			);
		if (this.bytes + data.length > ADVANCED_LIMITS.artifact)
			throw new BrowserError("invalid", "the staging folder is full; restart GlassTab to clear it");
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const path = join(await mkdtemp(join(this.dir, "f-")), name);
		await writeFile(path, data, { mode: 0o600 });
		this.count++;
		this.bytes += data.length;
		return path;
	}

	/** One piece of a file too large to send whole: a new file, or appended in order to one being staged. */
	stage(args: StageArgs): Promise<{ fileId: string; name: string; bytes: number }> {
		const problem = stageProblem(args);
		if (problem) return Promise.reject(new BrowserError("invalid", problem));
		return this.serial(async () => {
			const data = Buffer.from(args.data, "base64");
			if (args.fileId === undefined) {
				const path = await this.place(args.name, data);
				const fileId = `s${Date.now().toString(36)}${(++this.nextId).toString(36)}`;
				this.files.set(fileId, { name: args.name, path, bytes: data.length });
				return { fileId, name: args.name, bytes: data.length };
			}
			const f = this.files.get(args.fileId);
			if (!f || f.name !== args.name)
				throw new BrowserError("invalid", "no staged file with that id and name");
			if (args.offset !== f.bytes)
				throw new BrowserError(
					"invalid",
					`the next piece starts at ${f.bytes}, not ${args.offset}`,
				);
			if (f.bytes + data.length > ADVANCED_LIMITS.staged)
				throw new BrowserError(
					"invalid",
					`a staged file is at most ${ADVANCED_LIMITS.staged / 1024 / 1024} MiB`,
				);
			if (this.bytes + data.length > ADVANCED_LIMITS.artifact)
				throw new BrowserError(
					"invalid",
					"the staging folder is full; restart GlassTab to clear it",
				);
			const file = await open(f.path, "a");
			try {
				await file.write(data);
			} finally {
				await file.close();
			}
			f.bytes += data.length;
			this.bytes += data.length;
			return { fileId: args.fileId, name: f.name, bytes: f.bytes };
		});
	}

	/** An inline upload's file, written to the staging folder. Answers its path. */
	write(name: string, base64: string): Promise<string> {
		return this.serial(() => {
			const data = Buffer.from(base64, "base64");
			if (data.length > ADVANCED_LIMITS.upload)
				throw new BrowserError("invalid", "an inline file is at most 4 MiB; stage it instead");
			return this.place(name, data);
		});
	}

	/** The paths of staged files, once the pieces before have landed. Throws naming one that is not staged. */
	paths(ids: ReadonlyArray<string>): Promise<Array<string>> {
		return this.serial(async () =>
			ids.map((id) => {
				const f = this.files.get(id);
				if (!f)
					throw new BrowserError(
						"invalid",
						`no staged file ${id}; send it with stage_browser_file first`,
					);
				return f.path;
			}),
		);
	}

	/** Staged files an upload used: forgotten. Their bytes stay on disk till the daemon restarts. */
	forget(ids: ReadonlyArray<string>): void {
		for (const id of ids) this.files.delete(id);
	}

	has(id: string): boolean {
		return this.files.has(id);
	}

	/** A staged file, whole, for keep_image: taken till `release` or `giveBack`. */
	take(fileId: string, max: number): Promise<Uint8Array> {
		return this.serial(async () => {
			const f = this.files.get(fileId);
			if (!f)
				throw new BrowserError(
					"invalid",
					`no staged file ${fileId}; send it with stage_browser_file first`,
				);
			if (f.bytes > max)
				throw new BrowserError("invalid", `the staged file is ${f.bytes} bytes, over ${max}`);
			this.files.delete(fileId);
			this.taken.set(fileId, f);
			try {
				return new Uint8Array(await readFile(f.path));
			} catch (error) {
				this.giveBack(fileId);
				throw error;
			}
		});
	}

	release(fileId: string): void {
		this.taken.delete(fileId);
	}

	giveBack(fileId: string): void {
		const f = this.taken.get(fileId);
		if (!f) return;
		this.taken.delete(fileId);
		if (!this.files.has(fileId)) this.files.set(fileId, f);
	}
}

/**
 * A host path an upload names, as the policy allows it: refused unless local uploads are allowed or upload
 * directories are named. The path's links are followed (`realpath`) and it must be a regular file; with upload
 * directories only, it must be strictly inside one of them after their links are followed too, so `..` and a link
 * that leads out are refused. A path outside every upload directory is refused before anything else is said of
 * it, so the answer never tells whether a host path outside them exists or what kind of entry it is. Answers the
 * real path.
 */
export async function resolveUploadPath(
	path: string,
	policy: Pick<ControlPolicy, "allowLocalUploads" | "uploadDirs">,
): Promise<string> {
	if (!policy.allowLocalUploads && policy.uploadDirs.length === 0)
		throw new BrowserError("refused", LOCAL_UPLOAD_REFUSAL);
	if (!isAbsolute(path)) throw new BrowserError("invalid", `${path} is not an absolute path`);
	if (policy.allowLocalUploads) return await regularFile(path);
	const roots = await uploadRoots(policy.uploadDirs);
	let real: string;
	try {
		real = await realpath(path);
	} catch {
		const lexical = resolvePath(path);
		if (!roots.some((root) => strictlyInside(root, lexical))) throw outsideUploadDirs(path);
		throw new BrowserError("invalid", `${path} does not exist`);
	}
	if (!roots.some((root) => strictlyInside(root, real))) throw outsideUploadDirs(path);
	const info = await stat(real);
	if (!info.isFile()) throw new BrowserError("invalid", `${path} is not a regular file`);
	return real;
}

/** The real path of `path`, which must exist and be a regular file. */
async function regularFile(path: string): Promise<string> {
	let real: string;
	try {
		real = await realpath(path);
	} catch {
		throw new BrowserError("invalid", `${path} does not exist`);
	}
	const info = await stat(real);
	if (!info.isFile()) throw new BrowserError("invalid", `${path} is not a regular file`);
	return real;
}

/** Each upload directory that exists, as written (resolved) and with its links followed. */
async function uploadRoots(dirs: ReadonlyArray<string>): Promise<Array<string>> {
	const roots: Array<string> = [];
	for (const dir of dirs) {
		try {
			const real = await realpath(dir);
			roots.push(resolvePath(dir), real);
		} catch {}
	}
	return roots;
}

function strictlyInside(root: string, path: string): boolean {
	return path !== root && isPathInside(root, path);
}

function outsideUploadDirs(path: string): BrowserError {
	return new BrowserError(
		"refused",
		`${path} is outside the upload directories GlassTab was started with (--upload-dir)`,
	);
}

// The registry -------------------------------------------------------------------------------------------------

/** What the registry uses of the tab registry (tabs.ts `Tabs`). A test stands in for it. */
export interface TabsPort {
	get(id: string): TabSummary;
	popups(id: string): Array<TabSummary>;
	frames(id: string): Array<FrameInfo>;
	dialog(id: string): DialogInfo | null;
	answerDialog(id: string, accept: boolean, promptText?: string): Promise<void>;
	consoleEntries(id: string, query?: ConsoleQuery): LogRead<ConsoleEntry>;
	networkEntries(id: string, query?: NetworkQuery): LogRead<NetworkEntry>;
	responseBody(id: string, requestId: string, max?: number): Promise<MaskedBody | RefusedBody>;
	requestBody(id: string, requestId: string, max?: number): Promise<MaskedBody | RefusedBody>;
	downloads(tabId?: string): Array<DownloadSummary>;
	cancelDownload(id: string, downloadId: string): Promise<void>;
	debuggingPort(profile?: string): number | null;
}

export interface PageControlsOptions {
	/** The data folder: recordings and staged files are kept under it. */
	state: string;
	policy?: ControlPolicy;
	/** The machine is macOS. Default: this process's platform. */
	mac?: boolean;
	/** A tab's recording started, paused or stopped. */
	recordChanged?: (tabId: string, status: RecordStatus) => void;
	log?: (line: string) => void;
}

interface Entry {
	control: PageControl;
	handle: TabHandle;
	chooser: ChooserLock;
	attachedAt: number;
}

/**
 * Every attached tab's control. Pass `hooks()` to the tab registry (`TabsOptions.hooks`) and `bind` the registry
 * once it is made; the hooks make, suspend and end the controls as tabs come and go.
 */
export class PageControls {
	readonly recordings: RecordingStore;
	readonly staging: StagedFiles;
	readonly policy: ControlPolicy;
	private tabs: TabsPort | null = null;
	private readonly entries = new Map<string, Entry>();
	/** Each browser socket's listener for downloads, by socket. */
	private readonly browsers = new Map<CdpPort, () => void>();
	private readonly ending = new Set<Promise<void>>();
	private readonly mac: boolean;
	private readonly log: (line: string) => void;
	/** Reads and deletes of recordings with no tab to name. */
	private readonly shelf: Recorder;

	constructor(private readonly options: PageControlsOptions) {
		this.policy = options.policy ?? DEFAULT_POLICY;
		this.mac = options.mac ?? process.platform === "darwin";
		this.log = options.log ?? console.error;
		this.recordings = new RecordingStore(recordingsDir(options.state));
		this.staging = new StagedFiles(stagedDir(options.state));
		this.shelf = new Recorder(this.recordings, {
			send() {
				return Promise.reject(new BrowserError("invalid", "no tab"));
			},
			frameId: "",
			url: () => "",
			title: () => "",
			acting: () => false,
			requestId: (id) => id,
			screenshot: () => Promise.resolve(null),
			changed: () => {},
			fail(message): never {
				throw new BrowserError("invalid", message);
			},
		});
	}

	/** The tab registry this one follows. */
	bind(tabs: TabsPort): void {
		this.tabs = tabs;
	}

	/** The hooks to hand the tab registry. */
	hooks(): TabHooks {
		const controls = this;
		return {
			attached(tab) {
				controls.attached(tab);
			},
			detached(tab) {
				controls.entries.get(tab.id)?.control.detached();
			},
			released(tab) {
				controls.released(tab);
			},
		};
	}

	private port(): TabsPort {
		if (!this.tabs) throw new BrowserError("detached", "the tab registry is not ready");
		return this.tabs;
	}

	private attached(handle: TabHandle): void {
		const before = this.entries.get(handle.id);
		if (before) {
			// The tab is back on a new session (its browser restarted): its old control lets go, refs go stale.
			this.track(before.control.release());
			this.entries.delete(handle.id);
		}
		const chooser = before?.chooser ?? chooserLock();
		const runtime = `${handle.id}${(Date.now() % 46656).toString(36)}`;
		const controls = this;
		const id = handle.id;
		const control = new PageControl(
			{
				cdp: handle.cdp,
				session: handle.session,
				frameId: handle.targetId,
				recordings: this.recordings,
				recordChanged(status) {
					controls.options.recordChanged?.(id, status);
				},
				brief() {
					try {
						const t = controls.port().get(id);
						return { url: t.url, title: t.title, loading: t.loading };
					} catch {
						return { url: "", title: "", loading: false };
					}
				},
				dialog() {
					try {
						const d = controls.port().dialog(id);
						return d ? { type: d.type, message: d.message } : null;
					} catch {
						return null;
					}
				},
				popupsSince(at) {
					try {
						return controls
							.port()
							.popups(id)
							.filter((t) => (controls.entries.get(t.id)?.attachedAt ?? 0) >= at)
							.map((t) => t.url);
					} catch {
						return [];
					}
				},
				mac: this.mac,
				policy: this.policy,
				chooser,
			},
			runtime,
		);
		this.entries.set(id, { control, handle, chooser, attachedAt: Date.now() });
		this.follow(handle.cdp);
		if (!before) {
			// A window a page opened is a step of the opener's recording.
			try {
				const summary = this.port().get(id);
				if (summary.openerId)
					this.entries.get(summary.openerId)?.control.recorder.popup(summary.url);
			} catch {}
		}
	}

	private released(handle: TabHandle): void {
		const entry = this.entries.get(handle.id);
		if (!entry || entry.handle.session !== handle.session) return;
		this.entries.delete(handle.id);
		// A tab still listed is being let go of (the daemon stops); one that left the list was closed.
		let listed = true;
		try {
			this.port().get(handle.id);
		} catch {
			listed = false;
		}
		this.track(listed ? entry.control.release() : entry.control.dispose());
	}

	private track(work: Promise<void>): void {
		const run = work.catch((error: unknown) => this.log(`controls: ${errorText(error)}`));
		this.ending.add(run);
		void run.finally(() => this.ending.delete(run));
	}

	/** Downloads are the browser's events: each is told to the recorder of the tab whose page began it. */
	private follow(cdp: CdpPort): void {
		if (this.browsers.has(cdp)) return;
		const controls = this;
		const listener: CdpListener = function heard(method, p, session) {
			if (session !== undefined) return;
			if (method === "Browser.downloadWillBegin") {
				for (const entry of controls.entries.values())
					if (entry.handle.cdp === cdp && entry.handle.targetId === p.frameId) {
						const name = String(p.suggestedFilename ?? "download");
						entry.control.recorder.download({
							guid: String(p.guid),
							name,
							url: String(p.url ?? ""),
							mimeType: mimeTypeOf(name),
						});
					}
			} else if (method === "Browser.downloadProgress" && p.state !== "inProgress") {
				const bytes = typeof p.receivedBytes === "number" ? p.receivedBytes : 0;
				for (const entry of controls.entries.values())
					entry.control.recorder.downloadDone(
						String(p.guid),
						p.state === "completed" ? "completed" : "cancelled",
						bytes,
					);
			}
		};
		this.browsers.set(cdp, cdp.on(listener));
	}

	/** The tab's control. Throws `tab-not-found`, or `detached` while its debugger is away. */
	control(id: string): PageControl {
		const entry = this.entries.get(id);
		if (!entry) {
			this.port().get(id);
			throw new BrowserError("detached", `tab ${id} is not attached`);
		}
		if (!entry.control.isAttached) throw new BrowserError("detached", `tab ${id} is not attached`);
		return entry.control;
	}

	/** The tab's file chooser lock and live connection, for its plugins' actor (pageActor.ts). */
	actorPort(id: string): { cdp: CdpPort; session: string; chooser: ChooserLock } {
		const entry = this.entries.get(id);
		if (!entry) throw new BrowserError("detached", `tab ${id} is not attached`);
		return { cdp: entry.handle.cdp, session: entry.handle.session, chooser: entry.chooser };
	}

	// Tab-level reads, from the tab registry -----------------------------------------------------------------------

	console(id: string, args: ConsoleArgs = {}): LogRead<ConsoleEntry> {
		return this.port().consoleEntries(id, args);
	}

	network(id: string, args: NetworkArgs = {}): LogRead<NetworkEntry> {
		return this.port().networkEntries(id, args);
	}

	/** A response's body, masked whole (bodyMask.ts), then a byte range of it. */
	async responseBody(
		id: string,
		requestId: string,
		range: { offset?: number; maxBytes?: number } = {},
	): Promise<Obj> {
		return this.body(
			await this.port().responseBody(id, requestId, BROWSER_LIMITS.bodyBytes),
			range,
		);
	}

	/** A request's body (a POST's JSON or form), masked whole, then a byte range of it. */
	async requestBody(
		id: string,
		requestId: string,
		range: { offset?: number; maxBytes?: number } = {},
	): Promise<Obj> {
		return this.body(await this.port().requestBody(id, requestId, BROWSER_LIMITS.bodyBytes), range);
	}

	private body(body: MaskedBody | RefusedBody, range: { offset?: number; maxBytes?: number }): Obj {
		const problem = rangeProblem(range);
		if (problem) throw new BrowserError("invalid", problem);
		if (isRefused(body)) return { unavailable: body.refused };
		const offset = range.offset ?? 0;
		const max = range.maxBytes ?? ADVANCED_LIMITS.chunk;
		const text = body.text.slice(offset, offset + max);
		return {
			text,
			kind: body.kind,
			offset,
			next: offset + max < body.text.length ? offset + max : null,
			totalChars: body.text.length,
			truncated: body.truncated,
			masked: body.masked,
		};
	}

	frames(id: string): Array<FrameInfo> {
		return this.port().frames(id);
	}

	dialog(id: string): DialogInfo | null {
		return this.port().dialog(id);
	}

	answerDialog(id: string, accept: boolean, promptText?: string): Promise<void> {
		return this.port().answerDialog(id, accept, promptText);
	}

	popups(id: string): Array<TabSummary> {
		return this.port().popups(id);
	}

	downloads(id?: string): Array<DownloadSummary> {
		return this.port().downloads(id);
	}

	cancelDownload(id: string, downloadId: string): Promise<void> {
		return this.port().cancelDownload(id, downloadId);
	}

	/** Bytes of a finished download of the tab, from `offset`, as base64. */
	async downloadFile(
		id: string,
		downloadId: string,
		range: { offset?: number; maxBytes?: number } = {},
	): Promise<Obj> {
		const problem = rangeProblem(range);
		if (problem) throw new BrowserError("invalid", problem);
		const download = this.port()
			.downloads(id)
			.find((d) => d.id === downloadId);
		if (download?.state !== "done")
			throw new BrowserError("invalid", "that download is not there or not finished");
		const size = (await stat(download.path)).size;
		const offset = range.offset ?? 0;
		const data = Buffer.alloc(
			Math.min(range.maxBytes ?? ADVANCED_LIMITS.chunk, Math.max(0, size - offset)),
		);
		const file = await open(download.path, "r");
		try {
			const { bytesRead } = await file.read(data, 0, data.length, offset);
			return {
				data: data.subarray(0, bytesRead).toString("base64"),
				encoding: "base64",
				name: download.name,
				mimeType: download.mimeType,
				offset,
				next: offset + bytesRead < size ? offset + bytesRead : null,
				totalBytes: size,
			};
		} finally {
			await file.close();
		}
	}

	/** Chrome's own DevTools for the tab, on its loopback debugging port. */
	devtools(id: string): { url: string } {
		const entry = this.entries.get(id);
		const summary = this.port().get(id);
		const port = this.port().debuggingPort(summary.profile);
		if (!entry || port === null) throw new BrowserError("detached", `tab ${id} is not attached`);
		return { url: inspectorUrl(port, entry.handle.targetId) };
	}

	// Policy-checked calls -----------------------------------------------------------------------------------------

	stage(args: StageArgs): Promise<{ fileId: string; name: string; bytes: number }> {
		return this.staging.stage(args);
	}

	/**
	 * Files into a file input of the tab: staged ids and inline base64 by default; host paths only as the policy
	 * allows (`resolveUploadPath`). Staged ids are forgotten once they are in the input.
	 */
	async upload(
		id: string,
		args: UploadArgs,
	): Promise<{ uploaded: number; warnings: Array<string> }> {
		const problem = uploadProblem(args, this.policy);
		if (problem)
			throw new BrowserError(problem === LOCAL_UPLOAD_REFUSAL ? "refused" : "invalid", problem);
		const control = this.control(id);
		const ids = args.fileIds ?? [];
		const local: Array<string> = [];
		for (const path of args.paths ?? []) local.push(await resolveUploadPath(path, this.policy));
		const staged = await this.staging.paths(ids);
		const inline: Array<string> = [];
		for (const file of args.files ?? [])
			inline.push(await this.staging.write(file.name, file.data));
		const target =
			args.selector !== undefined
				? { selector: args.selector, ...(args.nth !== undefined ? { nth: args.nth } : {}) }
				: { ref: args.ref as string };
		const result = await control.upload(target, [...staged, ...inline, ...local]);
		this.staging.forget(ids);
		return result;
	}

	readStorage(id: string, args: StorageReadArgs): Promise<Obj> {
		return this.control(id).readStorage(args);
	}

	writeStorage(id: string, args: StorageWriteArgs): Promise<Obj> {
		return this.control(id).writeStorage(args);
	}

	cdp(id: string, method: string, params?: Obj): Promise<Obj> {
		return this.control(id).cdp(method, params);
	}

	evaluate(id: string, expression: string, awaitPromise = true): Promise<Obj> {
		return this.control(id).evaluate(expression, awaitPromise);
	}

	/**
	 * A recording call. `record` and `record-status` need the tab; listing, reading and deleting recordings do
	 * not (a recording outlives its tab).
	 */
	recording(id: string | undefined, args: RecordingArgs): Promise<Obj> {
		const problem = recordingProblem(args);
		if (problem) return Promise.reject(new BrowserError("invalid", problem));
		if (id !== undefined) return this.control(id).recording(args);
		if (args.command === "record" && args.operation !== "delete")
			return Promise.reject(new BrowserError("invalid", `${args.operation} needs a tab`));
		if (args.command === "record-status")
			return Promise.reject(new BrowserError("invalid", "record-status needs a tab"));
		if (args.command === "recording-read")
			for (const entry of this.entries.values())
				if (entry.control.recorder.status().id === args.recordingId)
					return entry.control.recording(args);
		return this.shelf.call(args);
	}

	/** Every tab's recording, what it is doing now. */
	recordStatus(): Map<string, RecordStatus> {
		const out = new Map<string, RecordStatus>();
		for (const [id, entry] of this.entries) out.set(id, entry.control.recorder.status());
		return out;
	}

	/** The daemon stops: every recording is saved as it stands. Resolves once they are on disk. */
	async dispose(): Promise<void> {
		for (const stop of this.browsers.values()) stop();
		this.browsers.clear();
		for (const entry of this.entries.values()) this.track(entry.control.release());
		this.entries.clear();
		await Promise.all([...this.ending]);
	}

	/** Resolves once the recordings being ended are saved. */
	async settled(): Promise<void> {
		await Promise.all([...this.ending]);
	}
}

/** The error code of an error a control call threw. */
export function errorCode(error: unknown): BrowserErrorCode {
	return error instanceof BrowserError ? error.code : "failed";
}
