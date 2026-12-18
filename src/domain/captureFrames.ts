// What a capture hands the store, built from what a plugin found on its page: a conversation's messages split
// into frames, an image, a file. Pure: the host does the I/O and hands in what only it can make (base64,
// thumbnails). Each frame is a capture message (captureWire.ts).

import { CAPTURE_LIMITS, type CaptureMessage, type Obj } from "./captureWire.js";

/** A frame carries at most this much chat text, whatever its message count. */
export const CHAT_FRAME_CHARS = 1_000_000;

function clip(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) : text;
}

/** A JPEG small enough for the wire (null: too big at any quality), and the image's own size. */
export interface Thumb {
	base64: string | null;
	width: number;
	height: number;
}

/** Which conversation a frame is of: the plugin's site id, the conversation's id, and its title. */
export interface Conversation {
	site: string;
	conversationId: string;
	title: string;
}

function head(c: Conversation): Obj {
	return {
		site: c.site,
		conversationId: c.conversationId,
		title: clip(c.title, CAPTURE_LIMITS.title),
	};
}

/**
 * A conversation's messages as `capture-chat` frames: each message clipped, split so no frame carries more than
 * `CAPTURE_LIMITS.messages` messages or `CHAT_FRAME_CHARS` characters. An empty conversation is one empty frame.
 */
export function chatFrames(c: Conversation, messages: ReadonlyArray<CaptureMessage>): Array<Obj> {
	const out: Array<Obj> = [];
	let frame: Array<CaptureMessage> = [];
	let chars = 0;
	function flush(): void {
		out.push({ type: "capture-chat", ...head(c), messages: frame });
		frame = [];
		chars = 0;
	}
	for (const m of messages) {
		const text = clip(m.text, CAPTURE_LIMITS.text);
		if (
			frame.length > 0 &&
			(chars + text.length > CHAT_FRAME_CHARS || frame.length >= CAPTURE_LIMITS.messages)
		)
			flush();
		frame.push({ ...m, text });
		chars += text.length;
	}
	if (frame.length > 0 || messages.length === 0) flush();
	return out;
}

/**
 * A key that is the same when nothing in the conversation changed: a plugin sends its frames again only when the
 * key moves.
 */
export function chatKey(c: Conversation, messages: ReadonlyArray<CaptureMessage>): string {
	const title = clip(c.title, CAPTURE_LIMITS.title);
	return `${title}|${messages.length}|${messages
		.map(function part(m) {
			return `${m.messageId}:${Math.min(m.text.length, CAPTURE_LIMITS.text)}`;
		})
		.join(",")}`;
}

export interface ImageFound {
	fileId: string;
	messageId?: string;
	at: number;
	mimeType: string;
	width?: number;
	height?: number;
	prompt?: string;
}

/** An image as its `capture-image` frame. `data`: its bytes in base64. `thumb`: what the host made of them. */
export function imageFrame(
	c: Conversation,
	found: ImageFound,
	data: string,
	thumb: Thumb | null,
): Obj {
	const width = found.width ?? thumb?.width;
	const height = found.height ?? thumb?.height;
	return {
		type: "capture-image",
		...head(c),
		fileId: found.fileId,
		...(found.messageId ? { messageId: found.messageId } : {}),
		at: found.at,
		mimeType: found.mimeType,
		...(width ? { width } : {}),
		...(height ? { height } : {}),
		...(found.prompt ? { prompt: clip(found.prompt, CAPTURE_LIMITS.prompt) } : {}),
		data,
		...(thumb?.base64 ? { thumb: thumb.base64 } : {}),
	};
}

/** A file as its `capture-file` frame. `data`: its bytes in base64. */
export function fileFrame(
	c: Conversation,
	found: { fileId: string; name: string; mimeType: string; at: number },
	data: string,
): Obj {
	return {
		type: "capture-file",
		...head(c),
		fileId: found.fileId,
		name: found.name,
		mimeType: found.mimeType,
		at: found.at,
		data,
	};
}

/** The store has seen the whole conversation: `capture-seen`. */
export function seenFrame(c: Pick<Conversation, "site" | "conversationId">): Obj {
	return { type: "capture-seen", site: c.site, conversationId: c.conversationId };
}
