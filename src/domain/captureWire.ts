// What a page plugin's capture hands the item store: a conversation's messages, its images and its files, as
// capture messages. Pure: checked where they arrive, so the store keeps nothing it did not understand. The plugin
// names the site (its own id); GlassTab ships no site plugins, so nothing here knows any site.

export type Obj = Record<string, unknown>;

export const CAPTURE_LIMITS = {
	/** One image's bytes. */
	image: 8 * 1024 * 1024,
	/** The thumbnail the host makes. */
	thumb: 256 * 1024,
	/** One file's bytes. */
	file: 8 * 1024 * 1024,
	/** Messages in one frame. */
	messages: 100,
	/** One message's text, in characters; a longer one is cut by the host. */
	text: 100_000,
	title: 300,
	prompt: 4000,
	/** Largest side of an image. */
	side: 32_768,
} as const;

export const CAPTURE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type CaptureImageType = (typeof CAPTURE_IMAGE_TYPES)[number];

/** A plugin's id, as the site a capture came from: lowercase, digits and dashes. */
export const CAPTURE_SITE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A conversation's, a message's or a file's id as a site gives it. */
export const CAPTURE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isCaptureSite(value: unknown): value is string {
	return typeof value === "string" && CAPTURE_SITE.test(value);
}

export function isCaptureId(value: unknown): value is string {
	return typeof value === "string" && CAPTURE_ID.test(value);
}

interface Meta {
	site: string;
	conversationId: string;
	title: string;
}

export interface CaptureMessage {
	messageId: string;
	role: "user" | "assistant" | "tool";
	text: string;
	at: number;
}

export type CaptureChatMsg = { type: "capture-chat" } & Meta & { messages: Array<CaptureMessage> };

export type CaptureImageMsg = { type: "capture-image" } & Meta & {
		fileId: string;
		messageId?: string;
		at: number;
		mimeType: CaptureImageType;
		width?: number;
		height?: number;
		prompt?: string;
		/** Base64. */
		data: string;
		/** Base64 JPEG. */
		thumb?: string;
	};

export type CaptureFileMsg = { type: "capture-file" } & Meta & {
		fileId: string;
		name: string;
		mimeType: string;
		at: number;
		/** Base64. */
		data: string;
	};

export type CaptureSeenMsg = { type: "capture-seen"; site: string; conversationId: string };

export type CaptureMsg = CaptureChatMsg | CaptureImageMsg | CaptureFileMsg | CaptureSeenMsg;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MIME = /^[a-z0-9.+-]{1,64}\/[a-z0-9.+-]{1,64}$/i;

/** Base64 of `bytes` bytes. */
export function base64Length(bytes: number): number {
	return Math.ceil(bytes / 3) * 4;
}

function isStr(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length <= max;
}

function isInt(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isMillis(value: unknown): value is number {
	return isInt(value, 0, 8_640_000_000_000_000);
}

function isData(value: unknown, maxBytes: number): value is string {
	return (
		isStr(value, base64Length(maxBytes)) &&
		value.length > 0 &&
		value.length % 4 === 0 &&
		BASE64.test(value)
	);
}

function meta(o: Obj): Meta | null {
	if (!isCaptureSite(o.site) || !isCaptureId(o.conversationId)) return null;
	if (!isStr(o.title, CAPTURE_LIMITS.title)) return null;
	return { site: o.site, conversationId: o.conversationId, title: o.title };
}

function message(value: unknown): CaptureMessage | null {
	if (typeof value !== "object" || value === null) return null;
	const o = value as Obj;
	if (!isCaptureId(o.messageId)) return null;
	if (o.role !== "user" && o.role !== "assistant" && o.role !== "tool") return null;
	if (!isStr(o.text, CAPTURE_LIMITS.text) || !isMillis(o.at)) return null;
	return { messageId: o.messageId, role: o.role, text: o.text, at: o.at };
}

function chat(o: Obj): CaptureChatMsg | null {
	const m = meta(o);
	if (!m || !Array.isArray(o.messages) || o.messages.length > CAPTURE_LIMITS.messages) return null;
	const messages: Array<CaptureMessage> = [];
	for (const raw of o.messages) {
		const parsed = message(raw);
		if (!parsed) return null;
		messages.push(parsed);
	}
	return { type: "capture-chat", ...m, messages };
}

function image(o: Obj): CaptureImageMsg | null {
	const m = meta(o);
	if (!m || !isCaptureId(o.fileId)) return null;
	if (o.messageId !== undefined && !isCaptureId(o.messageId)) return null;
	if (!isMillis(o.at)) return null;
	const mimeType = CAPTURE_IMAGE_TYPES.find(function same(t) {
		return t === o.mimeType;
	});
	if (!mimeType) return null;
	for (const side of [o.width, o.height])
		if (side !== undefined && !isInt(side, 1, CAPTURE_LIMITS.side)) return null;
	if (o.prompt !== undefined && !isStr(o.prompt, CAPTURE_LIMITS.prompt)) return null;
	if (!isData(o.data, CAPTURE_LIMITS.image)) return null;
	if (o.thumb !== undefined && !isData(o.thumb, CAPTURE_LIMITS.thumb)) return null;
	return {
		type: "capture-image",
		...m,
		fileId: o.fileId,
		...(typeof o.messageId === "string" ? { messageId: o.messageId } : {}),
		at: o.at,
		mimeType,
		...(typeof o.width === "number" ? { width: o.width } : {}),
		...(typeof o.height === "number" ? { height: o.height } : {}),
		...(typeof o.prompt === "string" ? { prompt: o.prompt } : {}),
		data: o.data,
		...(typeof o.thumb === "string" ? { thumb: o.thumb } : {}),
	};
}

function file(o: Obj): CaptureFileMsg | null {
	const m = meta(o);
	if (!m || !isCaptureId(o.fileId)) return null;
	if (!isStr(o.name, 255) || !/^[^/\\\0]+$/.test(o.name) || o.name === "." || o.name === "..")
		return null;
	if (typeof o.mimeType !== "string" || !MIME.test(o.mimeType)) return null;
	if (!isMillis(o.at) || !isData(o.data, CAPTURE_LIMITS.file)) return null;
	return {
		type: "capture-file",
		...m,
		fileId: o.fileId,
		name: o.name,
		mimeType: o.mimeType,
		at: o.at,
		data: o.data,
	};
}

/** A capture message a plugin emitted, checked. Null: not one the store keeps. */
export function asCaptureMsg(value: unknown): CaptureMsg | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const o = value as Obj;
	switch (o.type) {
		case "capture-chat":
			return chat(o);
		case "capture-image":
			return image(o);
		case "capture-file":
			return file(o);
		case "capture-seen":
			return isCaptureSite(o.site) && isCaptureId(o.conversationId)
				? { type: "capture-seen", site: o.site, conversationId: o.conversationId }
				: null;
		default:
			return null;
	}
}
