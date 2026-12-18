// What page plugins save to the item store (src/main/store.ts): an item of a standard kind, made of files, kept
// under its plugin's id as `<plugin>/<collection>/<item>`. Limits, file types, ids and safe names. Pure.

import type { ItemKind } from "../plugin.js";

export const ITEM_LIMITS = {
	/** One file, and every file of an item together. */
	file: 100 * 1024 * 1024,
	item: 100 * 1024 * 1024,
	files: 32,
	title: 300,
	collectionTitle: 300,
	meta: 20,
	metaKey: 100,
	metaValue: 500,
	sourceUrl: 4096,
} as const;

/** What an item's file may be typed as: data, documents and images. Nothing a browser would run as a page. */
export const ITEM_TYPES = [
	"application/octet-stream",
	"application/zip",
	"application/json",
	"application/pdf",
	"text/plain",
	"text/markdown",
	"text/csv",
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

const EXTENSION_TYPES: Readonly<Record<string, ItemType>> = {
	zip: "application/zip",
	json: "application/json",
	pdf: "application/pdf",
	txt: "text/plain",
	log: "text/plain",
	md: "text/markdown",
	markdown: "text/markdown",
	csv: "text/csv",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
};

/** A file's type from its name. Unknown (an HTML page included): `application/octet-stream`. */
export function itemTypeOf(path: string): ItemType {
	const ext = path.toLowerCase().split(".").at(-1) ?? "";
	return EXTENSION_TYPES[ext] ?? "application/octet-stream";
}

/** The type a file is kept as: what the plugin said when it is a known type and says more than bytes, else by name. */
export function itemTypeFor(path: string, said: string | undefined): ItemType {
	const known = ITEM_TYPES.find(function same(type) {
		return type === said && type !== "application/octet-stream";
	});
	return known ?? itemTypeOf(path);
}

export function isImageType(type: string): boolean {
	return type.startsWith("image/");
}

export function isItemKind(value: unknown): value is ItemKind {
	return value === "image" || value === "files" || value === "message";
}

/** A plugin's id, as the store's first folder: lowercase letters, digits and `-`. */
export const PLUGIN_ID = /^[a-z][a-z0-9-]{0,31}$/;
export function isPluginId(value: unknown): value is string {
	return typeof value === "string" && PLUGIN_ID.test(value);
}

/** A collection's id inside its plugin: one folder name, never hidden. */
const COLLECTION_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;
export function isCollectionId(value: unknown): value is string {
	return typeof value === "string" && COLLECTION_ID.test(value) && value !== "..";
}

/** An item's id inside its collection: one folder name, never hidden. */
const ITEM_ID = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}$/;
export function isItemId(value: unknown): value is string {
	return typeof value === "string" && ITEM_ID.test(value) && value !== "..";
}

/** An item's id in the store: `<plugin>/<collection>/<item>`, each part a folder name. */
export function isStoreItemId(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const parts = value.split("/");
	return (
		parts.length === 3 && isPluginId(parts[0]) && isCollectionId(parts[1]) && isItemId(parts[2])
	);
}

/** The longest store item id. */
export const STORE_ITEM_ID_MAX = 32 + 1 + 100 + 1 + 128;

/** Names inside an item's folder that are the store's own. */
export const RESERVED_ITEM_PATHS: ReadonlySet<string> = new Set(["item.json", "thumb.jpg"]);

/** A path inside an item: folders and a name of plain characters, never hidden, `..` or absolute. */
export function isItemPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 200) return false;
	return value.split("/").every(function plain(part) {
		return /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(part);
	});
}

/** A file name made safe to use as an item path: plain characters, no folders, never hidden. */
export function safeItemPath(name: string, fallback = "file"): string {
	const base = name.split(/[\\/]/).at(-1) ?? "";
	const plain = base
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^[.-]+/, "")
		.slice(0, 100);
	return isItemPath(plain) ? plain : fallback;
}

/** A new item id: time first, so ids sort by when they were made, then a random tail. */
export function newItemId(now: number, random: Uint8Array): string {
	const tail = Array.from(random.subarray(0, 4), function hex(byte) {
		return byte.toString(16).padStart(2, "0");
	}).join("");
	return `${now.toString(36)}-${tail}`;
}

/** Meta kept to plain text, at most `ITEM_LIMITS.meta` entries, each cut to its limits. */
export function boundedMeta(meta: unknown): Record<string, string> {
	if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return {};
	const kept: Record<string, string> = {};
	let count = 0;
	for (const [key, value] of Object.entries(meta)) {
		if (count >= ITEM_LIMITS.meta) break;
		if (typeof value !== "string" || key.length === 0) continue;
		kept[key.slice(0, ITEM_LIMITS.metaKey)] = value.slice(0, ITEM_LIMITS.metaValue);
		count++;
	}
	return kept;
}
