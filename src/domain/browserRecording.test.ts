import assert from "node:assert/strict";
import { test } from "node:test";
import { REDACTED } from "./browser.js";
import { recordingProblem } from "./browserAdvanced.js";
import {
	asPageEvent,
	asSecretReport,
	clock,
	describeTarget,
	isBodyFile,
	isRecordingId,
	makeRecordingId,
	type RecordingFile,
	recordingName,
	recordingOutline,
	recordingPrompt,
	type Step,
	summarize,
} from "./browserRecording.js";

const NOW = 1_800_000_000_000;
const button = { tag: "button", role: "button", name: "Generate", css: ["#go"], x: 10, y: 20 };

test("a page's report is checked, bounded and stamped", () => {
	const click = asPageEvent(JSON.stringify({ kind: "click", at: NOW - 5, target: button }), NOW);
	assert.deepEqual(click, { at: NOW - 5, kind: "click", target: button });
	// A page clock far off is replaced by the host's.
	assert.equal(asPageEvent(JSON.stringify({ kind: "click", at: 0, target: button }), NOW)?.at, NOW);
	for (const raw of [
		"not json",
		"[]",
		JSON.stringify({ kind: "evaluate", target: button }),
		JSON.stringify({ kind: "click" }),
		JSON.stringify({ kind: "key" }),
		"x".repeat(20_000),
	])
		assert.equal(asPageEvent(raw, NOW), null);
	const long = asPageEvent(
		JSON.stringify({
			kind: "fill",
			target: { ...button, name: "n".repeat(500) },
			value: "v".repeat(5000),
		}),
		NOW,
	);
	assert.ok((long?.target?.name?.length ?? 999) < 200);
	assert.ok((long?.value?.length ?? 9999) < 2100);
});

test("a secret field's value is never kept, whatever the page sent", () => {
	const fill = asPageEvent(
		JSON.stringify({ kind: "fill", target: button, value: "hunter2", secret: true }),
		NOW,
	);
	assert.equal(fill?.value, REDACTED);
	assert.equal(fill?.masked, true);
	assert.ok(!JSON.stringify(fill).includes("hunter2"));
});

test("files, selects, keys and scrolls keep their own fields", () => {
	assert.deepEqual(
		asPageEvent(
			JSON.stringify({
				kind: "files",
				target: { ...button, tag: "input" },
				files: [{ name: "beach.jpg", size: 5_100_000, type: "image/jpeg" }, "junk"],
			}),
			NOW,
		)?.files,
		[{ name: "beach.jpg", size: 5_100_000, type: "image/jpeg" }],
	);
	assert.deepEqual(
		asPageEvent(JSON.stringify({ kind: "select", target: button, values: ["Blue", 3] }), NOW)
			?.values,
		["Blue"],
	);
	assert.equal(
		asPageEvent(JSON.stringify({ kind: "key", value: "Shift+Tab" }), NOW)?.value,
		"Shift+Tab",
	);
	assert.deepEqual(
		asPageEvent(JSON.stringify({ kind: "scroll", scrollX: 0, scrollY: 1200.4 }), NOW)?.scroll,
		{ x: 0, y: 1200 },
	);
});

test("recording ids and names", () => {
	const id = makeRecordingId(NOW, 0.5);
	assert.equal(isRecordingId(id), true);
	for (const bad of ["", "r", "../r123456", "R1234567", "r1234567/x", 5])
		assert.equal(isRecordingId(bad), false);
	assert.equal(recordingName("  shop\ngenerate\u0007 "), "shop generate");
	assert.equal(recordingName("x".repeat(200)).length, 80);
	assert.equal(recordingName(undefined), "");
});

test("record arguments are checked before they reach a host", () => {
	function ok(a: object): string | null {
		return recordingProblem({ command: "record", ...a });
	}
	assert.equal(ok({ operation: "start" }), null);
	assert.equal(ok({ operation: "stop", name: "shop" }), null);
	assert.equal(ok({ operation: "mark", text: "wait for the results" }), null);
	assert.notEqual(ok({ operation: "mark" }), null);
	assert.notEqual(ok({ operation: "mark", text: "   " }), null);
	assert.notEqual(ok({ operation: "delete" }), null);
	assert.notEqual(ok({ operation: "delete", recordingId: "../etc" }), null);
	assert.notEqual(ok({ operation: "rewind" }), null);
	assert.notEqual(ok({ operation: "stop", name: "x".repeat(81) }), null);
	assert.equal(recordingProblem({ command: "recording-read", recordingId: "r1234567" }), null);
	assert.notEqual(
		recordingProblem({ command: "recording-read", recordingId: "r1234567", format: "xml" }),
		null,
	);
	assert.notEqual(recordingProblem({ command: "recordings", limit: 0 }), null);
});

function file(
	steps: Array<Omit<Step, "n" | "by" | "url">>,
	extra: Partial<RecordingFile> = {},
): RecordingFile {
	return {
		version: 1,
		id: "r1234567",
		name: "shop generate",
		startedAt: NOW,
		endedAt: NOW + 200_000,
		ended: "stopped",
		start: { url: "https://shop.example/create", title: "Create" },
		steps: steps.map((s, i) => ({
			n: i + 1,
			by: "user",
			url: "https://shop.example/create",
			...s,
		})),
		requests: [],
		dropped: { steps: 0, requests: 0, shots: 0 },
		...extra,
	};
}

test("the outline reads as steps, marks in place, requests and waits", () => {
	const r = file(
		[
			{
				at: NOW + 1000,
				kind: "files",
				target: { ...button, tag: "input", role: "button", name: "Upload" },
				files: [{ name: "beach.jpg", size: 5_100_000, type: "image/jpeg" }],
			},
			{ at: NOW + 2000, kind: "mark", text: "these images change every run" },
			{
				at: NOW + 3000,
				kind: "fill",
				target: { ...button, tag: "input", role: "textbox", name: "Prompt" },
				value: "golden hour",
			},
			{
				at: NOW + 4000,
				kind: "fill",
				target: { ...button, tag: "input", role: "textbox", name: "Password" },
				value: REDACTED,
				masked: true,
			},
			{ at: NOW + 5000, kind: "click", target: button, shot: true },
			{ at: NOW + 160_000, kind: "click", target: { ...button, name: "Download" } },
		],
		{
			requests: [
				{
					id: "a",
					at: NOW + 5100,
					method: "POST",
					url: "https://shop.example/api/generate",
					type: "Fetch",
					status: 202,
					finished: true,
				},
				...Array.from({ length: 30 }, (_, i) => ({
					id: `p${i}`,
					at: NOW + 10_000 + i * 4000,
					method: "GET",
					url: `https://shop.example/api/jobs/8f2?t=${i}`,
					type: "Fetch",
					status: 200,
					finished: true,
				})),
			],
		},
	);
	r.steps[1] = { ...(r.steps[1] as Step), kind: "mark" };
	const { text, next } = recordingOutline(r);
	assert.equal(next, null);
	assert.ok(text.includes("# shop generate · 5 steps · 1 marks · 3:20 · stopped"));
	assert.ok(text.includes('button "Upload" ← beach.jpg (5.1 MB)'));
	assert.ok(text.includes('✎ "these images change every run"'));
	assert.ok(text.includes('textbox "Prompt" ← "golden hour"'));
	assert.ok(text.includes(`textbox "Password" ← ${REDACTED}`));
	assert.ok(text.includes('button "Generate"'));
	assert.ok(text.includes("[shot]"));
	assert.ok(text.includes("→ POST /api/generate 202"));
	assert.match(text, /… 2:35 with no steps · GET \/api\/jobs\/8f2 ×30, last 200/);
	const paged = recordingOutline(r, { from: 2, limit: 2 });
	assert.equal(paged.next, 4);
	assert.ok(!paged.text.includes("Upload"));
});

test("agent steps say so, and a target with no name reads by selector", () => {
	const r = file([
		{
			at: NOW + 1000,
			kind: "click",
			target: { tag: "div", css: ["div.card:nth-of-type(2)"], x: 1, y: 2 },
		},
	]);
	(r.steps[0] as Step).by = "agent";
	assert.ok(recordingOutline(r).text.includes("div div.card:nth-of-type(2) (agent)"));
	assert.equal(
		describeTarget({ tag: "span", css: [], x: 3, y: 4, frame: "https://other.example/" }),
		"span at 3,4 (in frame https://other.example/)",
	);
});

test("summaries count steps and marks apart", () => {
	const r = file([
		{ at: NOW + 1, kind: "click", target: button },
		{ at: NOW + 2, kind: "mark", text: "note" },
	]);
	{
		const sum = summarize(r);
		assert.deepEqual([sum.steps, sum.marks, sum.url], [1, 1, "https://shop.example/create"]);
	}
	assert.equal(clock(3_725_000), "1:02:05");
	assert.equal(clock(65_000), "1:05");
});

test("the prompt for an agent names the recording, the tool and the skill", () => {
	const prompt = recordingPrompt({ id: "r1234567", name: 'shop "generate"' });
	assert.ok(prompt.includes("r1234567"));
	assert.ok(prompt.includes('"shop \\"generate\\""'));
	assert.ok(prompt.includes("read_browser_recording"));
	assert.ok(prompt.includes("page-plugin"));
});

test("saved bodies show beside their requests, those before the first step too, and read by path", () => {
	function saved(file: string): { file: string; bytes: number; mimeType: string } {
		return { file, bytes: 10, mimeType: "application/json" };
	}
	const r = file([{ at: NOW + 5000, kind: "click", target: button }], {
		endedAt: NOW + 30_000,
		requests: [
			{
				id: "m",
				at: NOW + 100,
				method: "GET",
				url: "https://shop.example/api/models",
				type: "Fetch",
				status: 200,
				finished: true,
				body: saved("bodies/1.json"),
			},
			{
				id: "a",
				at: NOW + 5100,
				method: "POST",
				url: "https://shop.example/api/generate",
				type: "Fetch",
				status: 202,
				finished: true,
				sent: saved("bodies/2-sent.json"),
				body: saved("bodies/3.json"),
			},
			...[0, 1, 2].map((i) => ({
				id: `p${i}`,
				at: NOW + 10_000 + i * 4000,
				method: "GET",
				url: "https://shop.example/api/jobs/8f2",
				type: "Fetch",
				status: 200,
				finished: true,
				body: saved(`bodies/${4 + i}.json`),
			})),
		],
		dropped: { steps: 0, requests: 0, shots: 0, bodies: 2 },
	});
	const { text } = recordingOutline(r);
	assert.ok(text.includes("# past the limits, not kept: 2 bodies"));
	assert.ok(text.includes("# 6 bodies saved, secrets masked"));
	assert.ok(text.includes("before the first step:"));
	assert.ok(text.includes("→ GET /api/models 200 [body bodies/1.json]"));
	assert.ok(
		text.includes("→ POST /api/generate 202 [sent bodies/2-sent.json] [body bodies/3.json]"),
	);
	assert.ok(text.includes("GET /api/jobs/8f2 ×3, last 200 [body bodies/6.json]"));
	assert.ok(!recordingOutline(r, { from: 2 }).text.includes("before the first step"));

	for (const ok of ["bodies/1.json", "bodies/12-sent.txt"]) assert.equal(isBodyFile(ok), true);
	for (const bad of ["../x", "bodies/../recording.json", "bodies/1.jpg", "1.json", "bodies/a.json"])
		assert.equal(isBodyFile(bad), false);
	const read = { command: "recording-read", recordingId: "r1234567" };
	assert.equal(recordingProblem({ ...read, body: "bodies/3.json", offset: 10 }), null);
	assert.notEqual(recordingProblem({ ...read, body: "../summary.json" }), null);
	assert.notEqual(recordingProblem({ ...read, body: "bodies/3.json", offset: -1 }), null);
});

test("a secret report carries a password field's value or its focus, and nothing else", () => {
	assert.deepEqual(asSecretReport(JSON.stringify({ kind: "secret", value: "hunter2" })), {
		kind: "secret",
		value: "hunter2",
	});
	assert.deepEqual(asSecretReport(JSON.stringify({ kind: "focus", secret: true })), {
		kind: "focus",
		secret: true,
	});
	assert.equal(asSecretReport(JSON.stringify({ kind: "secret", value: 5 })), null);
	assert.equal(asSecretReport(JSON.stringify({ kind: "fill", value: "x" })), null);
	assert.equal(asSecretReport("not json"), null);
	// A key in a password field says so, and keeps its key.
	const key = asPageEvent(
		JSON.stringify({
			kind: "key",
			value: "Enter",
			secret: true,
			target: { tag: "input", name: "P" },
		}),
		1000,
	);
	assert.equal(key?.secret, true);
});
