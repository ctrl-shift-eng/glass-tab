import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BrowserError } from "../domain/browser.js";
import type { RecordStatus } from "../domain/browserRecording.js";
import { RECORDER_BINDING } from "../domain/recorderScript.js";
import { tempDir } from "./fakes.test.js";
import { FakePort } from "./pageFakes.test.js";
import { Recorder, type RecorderPort, RecordingStore } from "./pageRecorder.js";

/** What a person types into the password field: never written anywhere. */
const TYPED = ["corr", "ect-", "horse-", "77"].join("");

/** Every file under `dir`, read as text. */
function everything(dir: string): string {
	let out = "";
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		out += statSync(path).isDirectory() ? everything(path) : readFileSync(path, "latin1");
	}
	return out;
}

function recorder() {
	const t = tempDir("recorder");
	const port = new FakePort();
	port.answer("Page.getFrameTree", { frameTree: { frame: { id: "F1" } } });
	port.answer("Page.createIsolatedWorld", { executionContextId: 3 });
	port.answer("Page.addScriptToEvaluateOnNewDocument", { identifier: "script-1" });
	const statuses: Array<RecordStatus> = [];
	const recPort: RecorderPort = {
		send: (method, params) => port.send(method, params, "S1"),
		frameId: "F1",
		url: () => "https://shop.example/login?auth_token=abc123456",
		title: () => "Sign in",
		acting: () => false,
		requestId: (id, hop) => (hop ? `${id}:${hop}` : id),
		screenshot: () => Promise.resolve(Buffer.from([0xff, 0xd8, 0xff])),
		changed: (s) => statuses.push(s),
		fail(message): never {
			throw new BrowserError("invalid", message);
		},
	};
	const dir = join(t.dir, "recordings");
	const store = new RecordingStore(dir);
	const rec = new Recorder(store, recPort);
	function page(payload: object) {
		rec.event("Runtime.bindingCalled", {
			name: RECORDER_BINDING,
			payload: JSON.stringify(payload),
		});
	}
	return { ...t, dir, port, rec, store, statuses, page };
}

describe("Recorder", () => {
	it("installs its script in a world of its own, and takes it out when stopped", async () => {
		const r = recorder();
		try {
			const status = await r.rec.call({ command: "record", operation: "start", name: "Login" });
			assert.equal(status.active, true);
			assert.deepEqual(r.port.sent("Runtime.addBinding")[0], {
				name: RECORDER_BINDING,
				executionContextName: "glasstab-recorder",
			});
			assert.equal(
				r.port.sent("Page.addScriptToEvaluateOnNewDocument")[0]?.worldName,
				"glasstab-recorder",
			);
			await assert.rejects(
				r.rec.call({ command: "record", operation: "start" }),
				/already recording/,
			);
			const { saved } = await r.rec.call({ command: "record", operation: "stop" });
			assert.equal((saved as { steps: number }).steps, 0);
			assert.deepEqual(r.port.sent("Page.removeScriptToEvaluateOnNewDocument")[0], {
				identifier: "script-1",
			});
			assert.equal(r.rec.status().active, false);
			assert.equal(r.statuses.at(-1)?.active, false);
		} finally {
			r.done();
		}
	});

	it("keeps a password out of its steps, bodies, addresses and files", async () => {
		const r = recorder();
		try {
			await r.rec.call({ command: "record", operation: "start" });
			const field = { tag: "input", type: "password", css: ["#pw"], x: 1, y: 2 };
			// The page reports what the field holds beside the step, which comes in redacted.
			r.page({ kind: "secret", value: TYPED });
			r.page({ kind: "fill", secret: true, target: field });
			r.page({ kind: "fill", value: "Ada", target: { tag: "input", css: ["#name"], x: 1, y: 2 } });
			// A request that carries the password back in its body and its address.
			r.port.answer("Network.getResponseBody", {
				body: JSON.stringify({ echo: TYPED, note: `you typed ${TYPED}` }),
				base64Encoded: false,
			});
			r.rec.event("Network.requestWillBeSent", {
				requestId: "R1",
				type: "Fetch",
				timestamp: 1,
				request: {
					url: `https://shop.example/api/login?check=${TYPED}`,
					method: "POST",
					headers: { "Content-Type": "application/json" },
					postData: JSON.stringify({ user: "ada", pass: TYPED }),
				},
			});
			r.rec.event("Network.responseReceived", {
				requestId: "R1",
				response: { status: 200, mimeType: "application/json" },
			});
			r.rec.event("Network.loadingFinished", { requestId: "R1", timestamp: 1.25 });
			const { saved } = await r.rec.call({ command: "record", operation: "stop" });
			const summary = saved as { id: string; steps: number };
			assert.equal(summary.steps, 2);

			const files = everything(r.dir);
			assert.ok(files.length > 0);
			assert.ok(!files.includes(TYPED), "the typed password is in a recording file");
			assert.ok(!files.includes("abc123456"), "a secret address parameter is in a recording file");
			assert.ok(files.includes("Ada"), "an ordinary value is kept");

			const read = await r.rec.call({
				command: "recording-read",
				recordingId: summary.id,
				format: "json",
			});
			const recording = read.recording as {
				steps: Array<{ value?: string; masked?: boolean; shot?: boolean }>;
				requests: Array<{
					url: string;
					body?: { file: string };
					sent?: { file: string };
					durationMs?: number;
				}>;
			};
			assert.equal(recording.steps[0]?.masked, true);
			assert.notEqual(recording.steps[0]?.shot, true, "no picture of a password step");
			assert.equal(recording.requests.length, 1);
			assert.equal(recording.requests[0]?.durationMs, 250);
			assert.ok(!recording.requests[0]?.url.includes(TYPED));
			const file = recording.requests[0]?.body?.file as string;
			const body = await r.rec.call({
				command: "recording-read",
				recordingId: summary.id,
				body: file,
			});
			assert.ok(!String(body.text).includes(TYPED));
			const sent = recording.requests[0]?.sent?.file as string;
			assert.ok(sent, "the sent body is kept");
		} finally {
			r.done();
		}
	});

	it("pauses, marks, lists and deletes", async () => {
		const r = recorder();
		try {
			await r.rec.call({ command: "record", operation: "start", name: "Cart" });
			await r.rec.call({ command: "record", operation: "mark", text: "before checkout" });
			await r.rec.call({ command: "record", operation: "pause" });
			await assert.rejects(
				r.rec.call({ command: "record", operation: "mark", text: "x" }),
				/paused/,
			);
			r.page({ kind: "click", target: { tag: "button", css: ["#buy"], x: 1, y: 2 } });
			await r.rec.call({ command: "record", operation: "resume" });
			const status = r.rec.status();
			assert.equal(status.marks, 1);
			const { saved } = await r.rec.call({ command: "record", operation: "stop" });
			const id = (saved as { id: string }).id;
			const list = await r.rec.call({ command: "recordings" });
			assert.equal(list.total, 1);
			assert.match(
				String((await r.rec.call({ command: "recording-read", recordingId: id })).outline),
				/before checkout/,
			);
			assert.deepEqual(
				await r.rec.call({ command: "record", operation: "delete", recordingId: id }),
				{
					deleted: true,
				},
			);
			await assert.rejects(
				r.rec.call({ command: "record", operation: "delete", recordingId: id }),
				/no recording/,
			);
		} finally {
			r.done();
		}
	});

	it("keeps what it had when its page closes", async () => {
		const r = recorder();
		try {
			await r.rec.call({ command: "record", operation: "start" });
			r.rec.event("Page.frameNavigated", { frame: { id: "F1", url: "https://shop.example/next" } });
			await r.rec.closed();
			const [kept] = await r.store.list();
			assert.equal(kept?.ended, "page closed");
			assert.equal(kept?.steps, 1);
			assert.equal(r.port.sent("Page.removeScriptToEvaluateOnNewDocument").length, 0);
		} finally {
			r.done();
		}
	});
});
