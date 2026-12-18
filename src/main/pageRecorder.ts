// Recordings of what a person does in a tab, for an agent to turn into an automation (browserRecording.ts), with
// the page script and step rules in recorderScript.ts.
//
// The recorder of a tab runs on its control's session (pageControl.ts). What the page's script reports comes
// through its binding; the control adds navigations, dialogs and the requests the page made, and the controls
// registry adds downloads and windows opened. A screenshot after each step is the page's own, from Chrome.
//
// Recordings are files in the data folder: `<home>/recordings/<id>/`, the recording as JSON, a summary for the
// list, one JPEG per screenshot, and under `bodies/` the JSON and text bodies of the requests it kept, masked
// (bodyMask.ts). They outlive the tab, until an agent deletes them. A password field's fill is never kept. What a
// person types into a password field is told to the recorder by its page script and kept in memory for that
// recording only: it is taken out, in every form, wherever it turns up (a body under a name no rule knows, an
// address, a step), and once more over everything written when it stops. Addresses lose their secret parameters
// and tokens (`maskUrl`). No screenshot is taken of a step in a password field, of a step something was taken out
// of, or while a password field has the focus.
//
// One recording operation at a time per tab (`serial`), and one start at a time per store, so two starts cannot
// both pass the limit. Saves of one recording go one after the other.

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type BodyKind,
	bodyKind,
	maskBody,
	maskSecrets,
	maskUrl,
	mimeOf,
	secretMatcher,
} from "../domain/bodyMask.js";
import type { RecordingArgs } from "../domain/browserAdvanced.js";
import type { Obj } from "../domain/browserOps.js";
import {
	asPageEvent,
	asSecretReport,
	isRecordingId,
	makeRecordingId,
	RECORDING_LIMITS,
	type RecordedRequest,
	type RecordingFile,
	type RecordingSummary,
	type RecordStatus,
	recordingName,
	recordingOutline,
	type SavedBody,
	type Step,
	summarize,
} from "../domain/browserRecording.js";
import {
	addStep,
	RECORDED_TYPES,
	RECORDER_BINDING,
	RECORDER_SCRIPT,
	RECORDER_WORLD,
	SHOT_MS,
} from "../domain/recorderScript.js";

/** The server's recordings, under one folder. Which are being made now is this process's to know. */
export class RecordingStore {
	/** Recordings being made by this process: one on disk still saying "recording" that is not here was cut short. */
	readonly active = new Set<string>();

	private starts: Promise<unknown> = Promise.resolve();
	private tmpN = 0;

	constructor(private readonly dir: string) {}

	/** One at a time over the whole store: counting the recordings and writing a new one's first file. */
	exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.starts.then(work, work);
		this.starts = run.catch(() => {});
		return run;
	}

	path(id: string, file = ""): string {
		if (!isRecordingId(id)) throw new Error("not a recording id");
		return join(this.dir, id, file);
	}

	shot(id: string, n: number): string {
		return this.path(id, `${n}.jpg`);
	}

	/** Written whole, then moved into place: a reader never sees half a file. */
	private async put(id: string, name: string, value: unknown) {
		await mkdir(this.path(id), { recursive: true, mode: 0o700 });
		const tmp = this.path(id, `${name}.${process.pid}-${++this.tmpN}.tmp`);
		await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
		await rename(tmp, this.path(id, name));
	}

	async save(r: RecordingFile) {
		await this.put(r.id, "recording.json", r);
		await this.put(r.id, "summary.json", summarize(r));
	}

	private live(s: RecordingSummary): RecordingSummary {
		return s.ended === "recording" && !this.active.has(s.id) ? { ...s, ended: "interrupted" } : s;
	}

	async list(): Promise<Array<RecordingSummary>> {
		const ids = await readdir(this.dir).catch(() => [] as Array<string>);
		const out: Array<RecordingSummary> = [];
		for (const id of ids.filter(isRecordingId)) {
			const raw = await readFile(this.path(id, "summary.json"), "utf8").catch(() => null);
			try {
				if (raw) {
					out.push(this.live(JSON.parse(raw) as RecordingSummary));
					continue;
				}
			} catch {}
			// No summary that reads (a save cut short, a file damaged): listed all the same, so it can be deleted.
			if (this.active.has(id)) continue;
			const at = await stat(this.path(id))
				.then((st) => st.mtimeMs)
				.catch(() => null);
			if (at === null) continue;
			out.push({
				id,
				name: "(unreadable recording)",
				startedAt: Math.round(at),
				endedAt: null,
				ended: "interrupted",
				url: "",
				steps: 0,
				marks: 0,
			});
		}
		return out.sort((a, b) => b.startedAt - a.startedAt);
	}

	async read(id: string): Promise<RecordingFile | null> {
		const raw = await readFile(this.path(id, "recording.json"), "utf8").catch(() => null);
		if (!raw) return null;
		let r: RecordingFile;
		try {
			r = JSON.parse(raw) as RecordingFile;
		} catch {
			return null;
		}
		if (r.version !== 1 || r.id !== id) return null;
		return r.ended === "recording" && !this.active.has(id) ? { ...r, ended: "interrupted" } : r;
	}

	/** Whether a recording's folder is there, whatever is in it. */
	async has(id: string): Promise<boolean> {
		return stat(this.path(id))
			.then((st) => st.isDirectory())
			.catch(() => false);
	}

	async remove(id: string) {
		await rm(this.path(id), { recursive: true, force: true });
	}
}

export type RecorderPort = {
	/** A protocol command on the recorded page's session. */
	send<T = Obj>(method: string, params?: object): Promise<T>;
	/** The page's main frame: its navigations are steps. */
	frameId: string;
	url(): string;
	title(): string;
	/** An agent's act is running on this page, or just finished. */
	acting(): boolean;
	/** Network entry ids as read_browser_network gives them, so read_browser_response finds a body. */
	requestId(requestId: string, hop: number): string;
	/** The page as it looks now, a JPEG at most `RECORDING_LIMITS.shotWidth` on its longest side. */
	screenshot(): Promise<Buffer | null>;
	/** What the page's recording is doing now, told to whoever shows the page. */
	changed(status: RecordStatus): void;
	fail(message: string): never;
};

type Live = {
	request: RecordedRequest;
	ts: number;
	hop: number;
	mimeType?: string;
};

type Timer = ReturnType<typeof setTimeout>;

/** Requests whose bodies are kept: what a document, a fetch or an XHR got back. Never an event stream's or a socket's. */
const BODY_TYPES: ReadonlySet<string> = new Set(["Document", "XHR", "Fetch"]);

export class Recorder {
	private rec: RecordingFile | null = null;
	private paused = false;
	/** The recorder script's handle, to take it out again. */
	private script: string | null = null;
	private live = new Map<string, Live>();
	private downloads = new Map<string, NonNullable<Step["download"]>>();
	private pendingShot: { step: Step; timer: Timer } | null = null;
	private shooting: Promise<void> = Promise.resolve();
	private shots = 0;
	private saveTimer: Timer | null = null;
	/** Bodies being read and written, in turn: a recording stops once they are on disk. */
	private bodies: Promise<void> = Promise.resolve();
	private bodyN = 0;
	private bodyBytes = 0;
	/** What the person typed into password fields while recording: in memory, for this recording only. */
	private secrets = new Set<string>();
	private secretRe: RegExp | null = null;
	/** A password field has the focus: no screenshot is taken. */
	private secretFocus = false;
	/** Start, stop, pause, resume, mark, delete and the tab's end, one at a time. */
	private ops: Promise<unknown> = Promise.resolve();
	/** Saves of the recording, one after the other. */
	private saving: Promise<void> = Promise.resolve();

	constructor(
		private readonly store: RecordingStore,
		private readonly port: RecorderPort,
	) {}

	status(): RecordStatus {
		const r = this.rec;
		if (!r) return { active: false, paused: false, steps: 0, marks: 0 };
		const sum = summarize(r);
		return {
			active: true,
			paused: this.paused,
			id: r.id,
			name: r.name,
			startedAt: r.startedAt,
			steps: sum.steps,
			marks: sum.marks,
		};
	}

	private changed() {
		this.port.changed(this.status());
	}

	/** `value` with what the person typed into password fields taken out, in every string in it. */
	private scrub<T>(value: T): T {
		const re = this.secretRe;
		function walk(v: unknown): unknown {
			if (typeof v === "string") return maskSecrets(v, re);
			if (Array.isArray(v)) return v.map(walk);
			if (typeof v === "object" && v !== null)
				return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
			return v;
		}
		return walk(value) as T;
	}

	/**
	 * The recording with what people and pages wrote cleaned once more: names, titles, addresses, step values and
	 * texts, element descriptions, file and download names. Ids, kinds, body paths and numbers are left as they are.
	 */
	private reclean(rec: RecordingFile): RecordingFile {
		const scrub = (v: string) => this.scrub(v);
		/** A copy with those of its string fields cleaned. */
		function fields<T extends object>(o: T, keys: Array<keyof T>): T {
			const out = { ...o };
			for (const k of keys) {
				const v = out[k];
				if (typeof v === "string") out[k] = scrub(v) as T[keyof T];
			}
			return out;
		}
		return {
			...fields(rec, ["name"]),
			start: fields(rec.start, ["url", "title"]),
			steps: rec.steps.map((s) => {
				const step = fields(s, ["url", "value", "text"]);
				if (s.target) {
					step.target = fields(s.target, [
						"name",
						"text",
						"label",
						"placeholder",
						"testId",
						"id",
						"href",
						"frame",
					]);
					step.target.css = s.target.css.map(scrub);
				}
				if (s.values) step.values = s.values.map(scrub);
				if (s.files) step.files = s.files.map((f) => fields(f, ["name"]));
				if (s.download) step.download = fields(s.download, ["name", "url"]);
				return step;
			}),
			requests: rec.requests.map((q) => fields(q, ["url"])),
		};
	}

	/** An address as it is kept: secret parameters masked, typed secrets taken out, then cut. */
	private address(url: string): string {
		return this.scrub(maskUrl(url)).slice(0, 2000);
	}

	/** A value typed into a password field, kept in memory to take it out of everything. */
	private secret(value: string) {
		if (value.length < 4 || this.secrets.has(value) || this.secrets.size >= 200) return;
		this.secrets.add(value);
		this.secretRe = secretMatcher(this.secrets);
	}

	// Installing in the page -----------------------------------------------------------------------------------

	/** Put the script in the page's frames: every new document gets it, and the ones there now. */
	private async install() {
		if (this.script) return;
		await this.port.send("Runtime.addBinding", {
			name: RECORDER_BINDING,
			executionContextName: RECORDER_WORLD,
		});
		const { identifier } = await this.port.send<{ identifier: string }>(
			"Page.addScriptToEvaluateOnNewDocument",
			{ source: RECORDER_SCRIPT, worldName: RECORDER_WORLD },
		);
		this.script = identifier;
		await this.inFrames(RECORDER_SCRIPT);
	}

	/** Run code in the recorder's world of each of the page's frames. */
	private async inFrames(expression: string) {
		type Tree = { frame: { id: string }; childFrames?: Array<Tree> };
		const { frameTree } = await this.port
			.send<{ frameTree: Tree }>("Page.getFrameTree")
			.catch(() => ({ frameTree: null as Tree | null }));
		const ids: Array<string> = [];
		function walk(t: Tree | null): void {
			if (!t) return;
			ids.push(t.frame.id);
			for (const c of t.childFrames ?? []) walk(c);
		}
		walk(frameTree);
		for (const frameId of ids) {
			const world = await this.port
				.send<{ executionContextId: number }>("Page.createIsolatedWorld", {
					frameId,
					worldName: RECORDER_WORLD,
				})
				.catch(() => null);
			if (world)
				await this.port
					.send("Runtime.evaluate", { expression, contextId: world.executionContextId })
					.catch(() => {});
		}
	}

	private async uninstall() {
		const identifier = this.script;
		this.script = null;
		if (!identifier) return;
		await this.port
			.send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
			.catch(() => {});
		await this.port.send("Runtime.removeBinding", { name: RECORDER_BINDING }).catch(() => {});
		await this.inFrames(
			"globalThis.__glasstabRecorder && (globalThis.__glasstabRecorder.on = false)",
		);
	}

	// What happens -----------------------------------------------------------------------------------------------

	/** An event of the recorded page's session. */
	event(method: string, p: Obj) {
		if (!this.rec) return;
		switch (method) {
			case "Runtime.bindingCalled": {
				if (p.name !== RECORDER_BINDING) return;
				const payload = String(p.payload ?? "");
				// What a password field holds, and its focus, are taken while paused too: a body may still be on its way.
				const report = asSecretReport(payload);
				if (report?.kind === "secret") this.secret(report.value);
				else if (report?.kind === "focus") this.secretFocus = report.secret;
				if (report || this.paused) return;
				const step = asPageEvent(payload, Date.now());
				if (step) this.add(step);
				return;
			}
			case "Page.javascriptDialogOpening":
				this.add({
					at: Date.now(),
					kind: "dialog",
					value: String(p.type),
					text: String(p.message),
				});
				return;
			case "Page.frameNavigated": {
				const frame = p.frame as { parentId?: string; url: string };
				if (frame.parentId) return;
				// A new document: the password field that had the focus is gone, often with no focusout.
				this.secretFocus = false;
				this.add({ at: Date.now(), kind: "navigate", value: frame.url });
				return;
			}
			case "Runtime.executionContextsCleared":
				this.secretFocus = false;
				return;
			case "Page.navigatedWithinDocument":
				if (p.frameId === this.port.frameId)
					this.add({ at: Date.now(), kind: "navigate", value: String(p.url) });
				return;
		}
		if (method.startsWith("Network.")) this.network(method, p);
	}

	private network(method: string, p: Obj) {
		const rec = this.rec;
		if (!rec) return;
		const key = String(p.requestId);
		const live = this.live.get(key);
		const keep = (request: RecordedRequest, ts: number, hop: number) => {
			if (rec.requests.length >= RECORDING_LIMITS.requests) {
				rec.dropped.requests++;
				return false;
			}
			request.url = this.address(request.url);
			rec.requests.push(request);
			this.live.set(key, { request, ts, hop });
			return true;
		};
		// Paused: nothing new is kept, but what was already going on still finishes.
		const fresh = method === "Network.requestWillBeSent" || method === "Network.webSocketCreated";
		if (this.paused && fresh && !(live && p.redirectResponse)) return;
		switch (method) {
			case "Network.requestWillBeSent": {
				const request = p.request as {
					url: string;
					method: string;
					headers?: Record<string, unknown>;
					postData?: string;
					hasPostData?: boolean;
				};
				let hop = 0;
				if (live && p.redirectResponse) {
					live.request.status = (p.redirectResponse as { status: number }).status;
					live.request.finished = true;
					hop = live.hop + 1;
				}
				const type = String(p.type ?? "Other");
				if (!RECORDED_TYPES.has(type)) {
					this.live.delete(key);
					return;
				}
				const kept = keep(
					{
						id: this.port.requestId(key, hop),
						at: Date.now(),
						method: request.method,
						url: request.url,
						type,
						finished: false,
					},
					Number(p.timestamp),
					hop,
				);
				const sent = this.live.get(key);
				if (kept && sent && hop === 0 && BODY_TYPES.has(type)) this.sent(key, sent, request);
				return;
			}
			case "Network.webSocketCreated":
				keep(
					{
						id: this.port.requestId(key, 0),
						at: Date.now(),
						method: "GET",
						url: String(p.url),
						type: "WebSocket",
						finished: false,
					},
					0,
					0,
				);
				return;
		}
		if (!live) return;
		const r = live.request;
		switch (method) {
			case "Network.responseReceived": {
				const response = p.response as { status: number; mimeType?: string };
				r.status = response.status;
				if (typeof response.mimeType === "string") live.mimeType = response.mimeType;
				return;
			}
			case "Network.loadingFinished":
			case "Network.loadingFailed":
				if (method === "Network.loadingFinished") this.received(key, live);
				r.finished = true;
				if (method === "Network.loadingFailed") r.failed = true;
				if (live.ts) r.durationMs = Math.round((Number(p.timestamp) - live.ts) * 1000);
				this.live.delete(key);
				return;
			case "Network.webSocketClosed":
				r.finished = true;
				this.live.delete(key);
		}
	}

	// Bodies -------------------------------------------------------------------------------------------------------

	/** What the page sent with a request it made: a POST's JSON or form fields. */
	private sent(
		key: string,
		live: Live,
		request: { headers?: Record<string, unknown>; postData?: string; hasPostData?: boolean },
	) {
		if (!request.hasPostData && request.postData === undefined) return;
		const type = Object.entries(request.headers ?? {}).find(
			([k]) => k.toLowerCase() === "content-type",
		)?.[1];
		const kind = typeof type === "string" ? bodyKind(type) : null;
		if (!kind) return;
		if (kind === "markup")
			return this.notKept(live.request, "sent", "HTML and XML bodies are not kept");
		const read =
			request.postData !== undefined
				? Promise.resolve(request.postData)
				: this.port
						.send<{ postData: string }>("Network.getRequestPostData", { requestId: key })
						.then((d) => d.postData);
		this.saveBody(live, "sent", read, kind, mimeOf(String(type)));
	}

	/** What came back, asked for the moment it finished, before Chrome lets the body go. */
	private received(key: string, live: Live) {
		const r = live.request;
		const kind = bodyKind(live.mimeType ?? "");
		if (!kind || !BODY_TYPES.has(r.type) || !/^https?:/.test(r.url)) return;
		if (kind === "markup") return this.notKept(r, "body", "HTML and XML bodies are not kept");
		const read = this.port
			.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", {
				requestId: key,
			})
			.then((b) => (b.base64Encoded ? Buffer.from(b.body, "base64").toString("utf8") : b.body));
		this.saveBody(live, "body", read, kind, mimeOf(live.mimeType ?? ""));
	}

	private notKept(r: RecordedRequest, slot: "body" | "sent", reason: string) {
		r.notKept = { ...r.notKept, [slot]: reason };
	}

	/**
	 * A body into the recording's `bodies/`, masked and cut to `RECORDING_LIMITS.body`, named on its request. Past
	 * `RECORDING_LIMITS.bodies` written, one is counted and not kept. One the browser no longer has is left out.
	 */
	private saveBody(
		live: Live,
		slot: "body" | "sent",
		read: Promise<string>,
		kind: BodyKind,
		mimeType: string,
	) {
		const rec = this.rec;
		if (!rec) return;
		const r = live.request;
		const drop = () => {
			rec.dropped.bodies = (rec.dropped.bodies ?? 0) + 1;
		};
		if (this.bodyBytes >= RECORDING_LIMITS.bodies) {
			read.catch(() => {});
			drop();
			return;
		}
		// Asked now, written in turn.
		const raw = read.catch(() => null);
		this.bodies = this.bodies
			.then(async () => {
				const text = await raw;
				if (!text) return;
				// What was typed into password fields out of the whole body first, then masked whole and cut: a value split
				// by the cut is not found.
				const masked = maskBody(this.scrub(text), kind, RECORDING_LIMITS.body);
				if ("refused" in masked) return this.notKept(r, slot, masked.refused);
				const data = Buffer.from(masked.text, "utf8");
				if (this.bodyBytes + data.length > RECORDING_LIMITS.bodies) return drop();
				this.bodyBytes += data.length;
				const file = `bodies/${++this.bodyN}${slot === "sent" ? "-sent" : ""}.${kind === "json" ? "json" : "txt"}`;
				await mkdir(this.store.path(rec.id, "bodies"), { recursive: true, mode: 0o700 });
				await writeFile(this.store.path(rec.id, file), data, { mode: 0o600 });
				const saved: SavedBody = { file, bytes: data.length, mimeType: mimeType.slice(0, 100) };
				if (masked.truncated) saved.truncated = true;
				if (masked.masked) saved.masked = masked.masked;
				r[slot] = saved;
			})
			.catch(() => {});
	}

	/** The page began a download (the controls registry hears it, from the browser). */
	download(d: { guid: string; name: string; url: string; mimeType: string }) {
		if (!this.rec) return;
		const download = {
			name: this.scrub(d.name).slice(0, 255),
			url: this.address(d.url),
			mimeType: d.mimeType.slice(0, 100),
			bytes: 0,
			state: "progressing",
		};
		this.downloads.set(d.guid, download);
		this.add({ at: Date.now(), kind: "download", download });
	}

	/** A download of the page's ended. */
	downloadDone(guid: string, state: "completed" | "cancelled", bytes: number) {
		const download = this.downloads.get(guid);
		if (!download) return;
		this.downloads.delete(guid);
		download.state = state;
		download.bytes = bytes;
		this.changed();
	}

	/** A window the page opened. */
	popup(url: string) {
		if (this.rec) this.add({ at: Date.now(), kind: "popup", value: url });
	}

	private add(raw: Omit<Step, "n" | "by" | "url">) {
		const rec = this.rec;
		if (!rec || (this.paused && raw.kind !== "paused")) return;
		const by = this.port.acting() && raw.kind !== "mark" ? "agent" : "user";
		// What the page said, with values taken out and addresses masked. A download's record is kept as it is (it was
		// cleaned when it began): its end is written into it.
		const s = { ...raw };
		let cleaned = false;
		const recorder = this;
		function scrub<T>(value: T): T {
			const out = recorder.scrub(value);
			if (JSON.stringify(out) !== JSON.stringify(value)) cleaned = true;
			return out;
		}
		if (s.target) {
			const target = scrub(s.target);
			if (target.href) target.href = this.address(target.href);
			if (target.frame) target.frame = this.address(target.frame);
			s.target = target;
		}
		if (s.value !== undefined)
			s.value =
				s.kind === "navigate" || s.kind === "popup"
					? this.address(s.value)
					: scrub(s.value).slice(0, RECORDING_LIMITS.value);
		if (s.values) s.values = scrub(s.values);
		if (s.text !== undefined) s.text = scrub(s.text).slice(0, 500);
		if (s.files) s.files = scrub(s.files);
		const step = addStep(rec, s, by, this.address(this.port.url()));
		if (!step) return;
		// No picture of a step in a password field, of one something was taken out of, or while a password field has
		// the focus: it could show what was typed.
		const private_ = step.masked || step.secret || cleaned || this.secretFocus;
		if (!["mark", "paused", "resumed"].includes(s.kind) && !private_) this.shoot(step);
		else {
			// A step that replaced one with its number (a fill typed on) leaves no picture of the one before.
			const rec = this.rec;
			if (rec)
				this.shooting = this.shooting
					.then(() => rm(this.store.shot(rec.id, step.n), { force: true }))
					.catch(() => {});
		}
		this.changed();
		this.saveSoon();
	}

	// Screenshots ------------------------------------------------------------------------------------------------

	/** After a step, a moment later. A step that comes first takes the last one's picture now: what it did is on screen. */
	private shoot(step: Step) {
		if (this.pendingShot) {
			clearTimeout(this.pendingShot.timer);
			const prev = this.pendingShot.step;
			this.pendingShot = null;
			this.capture(prev);
		}
		const timer = setTimeout(() => {
			if (this.pendingShot?.step !== step) return;
			this.pendingShot = null;
			this.capture(step);
		}, SHOT_MS);
		this.pendingShot = { step, timer };
	}

	private capture(step: Step) {
		const rec = this.rec;
		// A step folded away since (a fill typed on) is not shot: its number is the step's that replaced it.
		if (!rec || this.secretFocus || !rec.steps.includes(step)) return;
		if (this.shots >= RECORDING_LIMITS.shots) {
			rec.dropped.shots++;
			return;
		}
		this.shots++;
		this.shooting = this.shooting
			.then(async () => {
				const image = await this.port.screenshot();
				if (!image || !rec.steps.includes(step)) return;
				await writeFile(this.store.shot(rec.id, step.n), image, { mode: 0o600 });
				step.shot = true;
			})
			.catch(() => {});
	}

	private saveSoon() {
		if (this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			// A failed autosave is not fatal: the next save, or the stop's, writes it all again.
			if (this.rec) this.persist(this.rec).catch(() => {});
		}, 2000);
	}

	/** Saves the recording after any save before it: two never write its files at once. */
	private persist(rec: RecordingFile): Promise<void> {
		const run = this.saving.then(() => this.store.save(rec));
		this.saving = run.catch(() => {});
		return run;
	}

	/** One record operation at a time on this tab: a stop waits for a start being installed, and so on. */
	private serial<T>(work: () => Promise<T>): Promise<T> {
		const run = this.ops.then(work, work);
		this.ops = run.catch(() => {});
		return run;
	}

	/** A name as it is kept: values taken out, then one line, trimmed and cut. */
	private name(raw: unknown): string {
		return recordingName(typeof raw === "string" ? this.scrub(raw) : raw);
	}

	private async start(rawName: unknown): Promise<RecordStatus> {
		if (this.rec) this.port.fail("this page is already recording; stop it first");
		this.secrets.clear();
		this.secretRe = null;
		this.secretFocus = false;
		const now = Date.now();
		const rec: RecordingFile = {
			version: 1,
			id: makeRecordingId(now, Math.random()),
			name: this.name(rawName),
			startedAt: now,
			endedAt: null,
			ended: "recording",
			start: {
				url: this.address(this.port.url()),
				title: this.scrub(this.port.title()).slice(0, 300),
			},
			steps: [],
			requests: [],
			dropped: { steps: 0, requests: 0, shots: 0 },
		};
		// Counted and written in one go over the whole store: two tabs starting at once cannot both pass the limit.
		await this.store.exclusive(async () => {
			if ((await this.store.list()).length >= RECORDING_LIMITS.recordings)
				this.port.fail(
					`this server keeps ${RECORDING_LIMITS.recordings} recordings; delete some first (delete_browser_recording)`,
				);
			this.store.active.add(rec.id);
			try {
				await this.store.save(rec);
			} catch (error) {
				this.store.active.delete(rec.id);
				throw error;
			}
		});
		this.rec = rec;
		this.paused = false;
		this.shots = 0;
		this.bodyN = 0;
		this.bodyBytes = 0;
		try {
			await this.install();
		} catch (error) {
			this.store.active.delete(rec.id);
			this.rec = null;
			await this.uninstall();
			await this.store.remove(rec.id).catch(() => {});
			throw error;
		}
		this.changed();
		return this.status();
	}

	private async stop(rawName: unknown, ended: "stopped" | "page closed" = "stopped") {
		const rec = this.rec;
		if (!rec) this.port.fail("this page is not recording");
		if (this.pendingShot) {
			clearTimeout(this.pendingShot.timer);
			const step = this.pendingShot.step;
			this.pendingShot = null;
			if (ended === "stopped") this.capture(step);
		}
		await this.shooting;
		await this.bodies;
		if (this.saveTimer) clearTimeout(this.saveTimer);
		this.saveTimer = null;
		if (ended === "stopped") await this.uninstall();
		this.rec = null;
		// A body asked for while it stopped is on disk before the recording says what it has.
		await this.bodies;
		this.paused = false;
		this.live.clear();
		this.downloads.clear();
		rec.endedAt = Date.now();
		rec.ended = ended;
		const name = this.name(rawName);
		if (name) rec.name = name;
		if (!rec.name) {
			const host = URL.parse(rec.start.url)?.hostname ?? "page";
			rec.name = `${host} ${new Date(rec.startedAt).toISOString().slice(0, 16).replace("T", " ")}`;
		}
		const final = await this.finish(rec);
		this.store.active.delete(rec.id);
		this.changed();
		return summarize(final);
	}

	/**
	 * The last save of a recording: after any autosave still writing, with what was typed into password fields taken
	 * out once more of everything it has (a value told after a body was written), and then forgotten.
	 */
	private async finish(rec: RecordingFile): Promise<RecordingFile> {
		await this.saving;
		const re = this.secretRe;
		let final = rec;
		if (re) {
			for (const q of rec.requests)
				for (const saved of [q.body, q.sent]) {
					if (!saved) continue;
					const path = this.store.path(rec.id, saved.file);
					const text = await readFile(path, "utf8").catch(() => null);
					if (text === null) continue;
					const masked = maskSecrets(text, re);
					if (masked === text) continue;
					const tmp = `${path}.${process.pid}.tmp`;
					await writeFile(tmp, masked, { mode: 0o600 });
					await rename(tmp, path);
					saved.bytes = Buffer.byteLength(masked, "utf8");
				}
			final = this.reclean(rec);
		}
		this.secrets.clear();
		this.secretRe = null;
		this.secretFocus = false;
		await this.persist(final);
		return final;
	}

	async call(a: RecordingArgs): Promise<Obj> {
		switch (a.command) {
			case "record-status":
				return this.status();
			case "recordings": {
				const all = await this.store.list();
				const start = Number(a.start ?? 0);
				const limit = Number(a.limit ?? 50);
				return {
					recordings: all.slice(start, start + limit),
					total: all.length,
					next: start + limit < all.length ? start + limit : null,
					here: this.status(),
				};
			}
			case "recording-read": {
				const id = String(a.recordingId);
				// What is being recorded now reads as it stands, cleaned once more as it is read.
				const kept = this.rec?.id === id ? this.rec : await this.store.read(id);
				if (!kept) this.port.fail("no recording with that id on this server");
				const r = this.reclean(kept);
				if (a.body !== undefined) {
					const file = String(a.body);
					const request = r.requests.find((q) => q.body?.file === file || q.sent?.file === file);
					if (!request) return { unavailable: "this recording saved no body by that name" };
					const raw = await readFile(this.store.path(id, file), "utf8").catch(() => null);
					if (raw === null) return { unavailable: "the body is gone" };
					const text = this.scrub(raw);
					const offset = Number(a.offset ?? 0);
					const end = Math.min(text.length, offset + RECORDING_LIMITS.bodyRead);
					return {
						request,
						part: request.body?.file === file ? "response" : "sent",
						text: text.slice(offset, end),
						offset,
						next: end < text.length ? end : null,
						totalChars: text.length,
					};
				}
				if (a.step !== undefined) {
					const step = r.steps.find((s) => s.n === a.step);
					if (!step?.shot) return { unavailable: "that step has no screenshot" };
					const data = await readFile(this.store.shot(id, step.n)).catch(() => null);
					if (!data) return { unavailable: "the screenshot is gone" };
					return {
						step,
						mimeType: "image/jpeg",
						data: data.toString("base64"),
						offset: 0,
						next: null,
					};
				}
				if (a.format === "json") {
					const from = Number(a.from ?? 1);
					const limit = Number(a.limit ?? RECORDING_LIMITS.outlineDefault);
					const steps = r.steps.filter((s) => s.n >= from).slice(0, limit);
					const first = steps[0]?.at ?? r.startedAt;
					const rest = r.steps.find((s) => s.n > (steps.at(-1)?.n ?? Number.POSITIVE_INFINITY));
					const until = rest?.at ?? Number.POSITIVE_INFINITY;
					return {
						summary: summarize(r),
						recording: {
							...r,
							steps,
							requests: r.requests.filter((q) => q.at >= first && q.at < until),
						},
						next: rest?.n ?? null,
					};
				}
				const outline = recordingOutline(r, {
					...(typeof a.from === "number" ? { from: a.from } : {}),
					...(typeof a.limit === "number" ? { limit: a.limit } : {}),
				});
				return { summary: summarize(r), outline: outline.text, next: outline.next };
			}
		}
		return this.serial(() => this.operate(a));
	}

	private async operate(a: RecordingArgs): Promise<Obj> {
		switch (a.operation) {
			case "start":
				return this.start(a.name);
			case "stop":
				return { saved: await this.stop(a.name) };
			case "pause":
			case "resume": {
				if (!this.rec) this.port.fail("this page is not recording");
				const pause = a.operation === "pause";
				if (pause !== this.paused) {
					if (pause) this.add({ at: Date.now(), kind: "paused" });
					this.paused = pause;
					if (!pause) this.add({ at: Date.now(), kind: "resumed" });
				}
				return this.status();
			}
			case "mark":
				if (!this.rec) this.port.fail("this page is not recording");
				if (this.paused) this.port.fail("the recording is paused; resume it to mark");
				this.add({ at: Date.now(), kind: "mark", text: String(a.text).trim() });
				return this.status();
			case "delete": {
				const id = String(a.recordingId);
				if (this.store.active.has(id))
					this.port.fail("that recording is still going; stop it first");
				// A folder whose files do not read is deleted all the same.
				if (!isRecordingId(id) || !(await this.store.has(id)))
					this.port.fail("no recording with that id on this server");
				await this.store.remove(id);
				return { deleted: true };
			}
		}
		this.port.fail("unknown record operation");
	}

	/** The page is gone: what was recorded is kept, ended by the page closing. */
	closed(): Promise<void> {
		return this.serial(async () => {
			if (this.rec) await this.stop(undefined, "page closed").catch(() => {});
		});
	}

	/**
	 * The server lets go of the tab, which carries on in Chrome: what was recorded is saved as it stands and reads as
	 * interrupted, since no process makes it any more.
	 */
	suspend(): Promise<void> {
		return this.serial(async () => {
			const rec = this.rec;
			if (!rec) return;
			if (this.pendingShot) clearTimeout(this.pendingShot.timer);
			if (this.saveTimer) clearTimeout(this.saveTimer);
			this.pendingShot = null;
			this.saveTimer = null;
			this.rec = null;
			this.store.active.delete(rec.id);
			await this.shooting;
			await this.bodies;
			await this.finish(rec).catch(() => {});
		});
	}
}
