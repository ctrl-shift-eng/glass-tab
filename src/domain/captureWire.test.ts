import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chatFrames, chatKey, fileFrame, imageFrame, seenFrame } from "./captureFrames.js";
import { asCaptureMsg, base64Length, CAPTURE_LIMITS, type CaptureMessage } from "./captureWire.js";

const conversation = { site: "example-chat", conversationId: "c-123", title: "Planning" };
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

function messages(n: number, text = "hello"): Array<CaptureMessage> {
	return Array.from({ length: n }, (_, i) => ({
		messageId: `m${i}`,
		role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
		text,
		at: 1_700_000_000_000 + i,
	}));
}

describe("capture frames", () => {
	it("splits a long conversation by count and by characters", () => {
		const frames = chatFrames(conversation, messages(CAPTURE_LIMITS.messages + 5));
		assert.equal(frames.length, 2);
		assert.equal(((frames[0]?.messages ?? []) as Array<unknown>).length, CAPTURE_LIMITS.messages);
		const big = chatFrames(conversation, messages(12, "x".repeat(CAPTURE_LIMITS.text)));
		assert.equal(big.length, 2);
		for (const frame of [...frames, ...big]) assert.ok(asCaptureMsg(frame), "each frame is valid");
	});

	it("sends one empty frame for an empty conversation", () => {
		const frames = chatFrames(conversation, []);
		assert.equal(frames.length, 1);
		assert.deepEqual(asCaptureMsg(frames[0]), {
			type: "capture-chat",
			...conversation,
			messages: [],
		});
	});

	it("clips a message and keys the conversation", () => {
		const long = messages(1, "y".repeat(CAPTURE_LIMITS.text + 10));
		const [frame] = chatFrames(conversation, long);
		const first = ((frame?.messages ?? []) as Array<CaptureMessage>)[0];
		assert.equal(first?.text.length, CAPTURE_LIMITS.text);
		assert.equal(chatKey(conversation, long), chatKey(conversation, long));
		assert.notEqual(chatKey(conversation, long), chatKey(conversation, messages(1)));
	});

	it("builds image, file and seen frames the wire takes", () => {
		const image = imageFrame(
			conversation,
			{ fileId: "f1", at: 5, mimeType: "image/png", prompt: "p".repeat(5000) },
			png,
			{ base64: png, width: 10, height: 20 },
		);
		const parsed = asCaptureMsg(image);
		assert.equal(parsed?.type, "capture-image");
		assert.equal(parsed && "width" in parsed ? parsed.width : 0, 10);
		assert.equal(String(image.prompt).length, CAPTURE_LIMITS.prompt);
		const file = fileFrame(
			conversation,
			{ fileId: "f2", name: "notes.md", mimeType: "text/markdown", at: 6 },
			png,
		);
		assert.equal(asCaptureMsg(file)?.type, "capture-file");
		assert.deepEqual(asCaptureMsg(seenFrame(conversation)), {
			type: "capture-seen",
			site: conversation.site,
			conversationId: conversation.conversationId,
		});
	});
});

describe("capture messages", () => {
	it("refuses what the store does not understand", () => {
		const good = chatFrames(conversation, messages(1))[0] as Record<string, unknown>;
		assert.ok(asCaptureMsg(good));
		for (const bad of [
			null,
			[],
			{ ...good, type: "capture-video" },
			{ ...good, site: "Bad Site" },
			{ ...good, conversationId: "../x" },
			{ ...good, title: "t".repeat(CAPTURE_LIMITS.title + 1) },
			{ ...good, messages: [{ messageId: "m", role: "robot", text: "", at: 1 }] },
		])
			assert.equal(asCaptureMsg(bad), null, JSON.stringify(bad)?.slice(0, 80));
	});

	it("checks images and files", () => {
		const base = {
			type: "capture-image",
			...conversation,
			fileId: "f",
			at: 1,
			mimeType: "image/png",
		};
		assert.ok(asCaptureMsg({ ...base, data: png }));
		assert.equal(asCaptureMsg({ ...base, data: "" }), null);
		assert.equal(asCaptureMsg({ ...base, data: "!!!!" }), null);
		assert.equal(asCaptureMsg({ ...base, mimeType: "image/bmp", data: png }), null);
		assert.equal(asCaptureMsg({ ...base, width: 0, data: png }), null);
		const file = { type: "capture-file", ...conversation, fileId: "f", at: 1, data: png };
		assert.ok(asCaptureMsg({ ...file, name: "a.txt", mimeType: "text/plain" }));
		assert.equal(asCaptureMsg({ ...file, name: "../a.txt", mimeType: "text/plain" }), null);
		assert.equal(asCaptureMsg({ ...file, name: "a.txt", mimeType: "nope" }), null);
		assert.equal(base64Length(3), 4);
		assert.equal(base64Length(4), 8);
	});
});
