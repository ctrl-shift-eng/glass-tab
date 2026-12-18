// A local image an agent keeps in the item store (`keep_image`): bytes sent over MCP or staged, never a path,
// kept as an item of kind `image` under the server's own plugin id, `local/<collection>/<name>`. Also an image's
// size from its header. Pure.

import { ADVANCED_LIMITS } from "./browserAdvanced.js";

/** The server's own plugin id in the store: no page plugin may take it. */
export const LOCAL_PLUGIN = "local";

export const LOCAL_IMAGE_LIMITS = {
	/** An image sent whole in `data`: as large as one file upload_browser_files takes whole. */
	inline: ADVANCED_LIMITS.upload,
	/** An image staged in pieces with stage_browser_file. */
	staged: ADVANCED_LIMITS.staged,
} as const;

/**
 * A name or collection: one folder name of plain characters, not starting with a dot (never `.`, `..` or hidden).
 * Lowercase only: a disk that ignores case would make `Front` and `front` two ids and one folder.
 */
export const LOCAL_SEGMENT = /^[a-z0-9_-][a-z0-9_.-]{0,99}$/;

/** What LOCAL_SEGMENT asks, in words: the error a bad name or collection gets. */
export const LOCAL_SEGMENT_RULE =
	"lowercase letters, digits, _ . - only (no uppercase: some disks ignore case), at most 100, not starting with a dot";

export function isLocalSegment(value: unknown): value is string {
	return typeof value === "string" && LOCAL_SEGMENT.test(value);
}

/**
 * A `local/` id with an uppercase letter. None is ever kept (keep_image refuses one), but on a disk that ignores
 * case it would find the lowercase item: so it finds nothing. Other plugins' ids are theirs, as they are.
 */
export function isUppercaseLocalId(id: string): boolean {
	return id.startsWith(`${LOCAL_PLUGIN}/`) && /[A-Z]/.test(id);
}

/** The image types a local image may be. */
export type LocalImageType = "image/png" | "image/jpeg" | "image/webp";

export const LOCAL_IMAGE_EXT: Record<LocalImageType, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
};

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

function startsWith(bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0): boolean {
	return (
		bytes.length >= at + prefix.length &&
		prefix.every(function same(b, i) {
			return bytes[at + i] === b;
		})
	);
}

function ascii(text: string): Array<number> {
	return [...text].map(function code(c) {
		return c.charCodeAt(0);
	});
}

/** The image the bytes are, by their signature: PNG, JPEG or WebP. Null: none of those. */
export function localImageType(bytes: Uint8Array): LocalImageType | null {
	if (startsWith(bytes, PNG)) return "image/png";
	if (startsWith(bytes, JPEG)) return "image/jpeg";
	if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
	return null;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Strict base64: whole groups of four, the standard alphabet, padding only at the end. */
export function isBase64(value: unknown): value is string {
	return typeof value === "string" && value.length % 4 === 0 && BASE64.test(value);
}

/** A PNG's or JPEG's size in pixels, from its header. Null: neither, or cut short. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.length >= 24 && startsWith(bytes, PNG))
		return { width: view.getUint32(16), height: view.getUint32(20) };
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
	let at = 2;
	while (at + 9 < bytes.length) {
		if (bytes[at] !== 0xff) return null;
		const marker = bytes[at + 1] as number;
		const length = view.getUint16(at + 2);
		// Start of frame: baseline, progressive and the rest, not DHT (c4), JPG (c8) or DAC (cc).
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
			return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
		at += 2 + length;
	}
	return null;
}
