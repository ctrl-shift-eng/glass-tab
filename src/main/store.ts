// The item store on disk: what page plugins save (`context.items.save`) and images an agent keeps (`keep_image`),
// under `<home>/items`:
//
//   <plugin>/<collection>/<item>/item.json   the item: kind, title, its files, its picture, where it came from
//   <plugin>/<collection>/<item>/<files>     the item's files, and thumb.jpg beside an image when one was made
//   index.jsonl                              one line per item written, newest last
//
// Every file is written to a temporary name and renamed, so a reader never sees half of one. Writes go one at a
// time, so index lines never interleave. Thumbnails are optional: on macOS the built-in `sips` makes a JPEG of at
// most 512 px; elsewhere an image is kept without one.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	appendFile,
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	boundedMeta,
	ITEM_LIMITS,
	type ItemType,
	isCollectionId,
	isImageType,
	isItemId,
	isItemKind,
	isItemPath,
	isPluginId,
	isStoreItemId,
	itemTypeFor,
	newItemId,
	RESERVED_ITEM_PATHS,
} from "../domain/captureItems.js";
import {
	imageSize,
	isLocalSegment,
	isUppercaseLocalId,
	LOCAL_IMAGE_EXT,
	LOCAL_IMAGE_LIMITS,
	LOCAL_PLUGIN,
	LOCAL_SEGMENT_RULE,
	localImageType,
} from "../domain/localImage.js";
import type { CapturedItemInput, ItemKind, SavedItem } from "../plugin.js";
import { DEFAULT_PROFILE } from "./profiles.js";

/** A JPEG thumbnail and the image's own size. */
export interface Thumbnail {
	jpeg: Uint8Array;
	width: number;
	height: number;
}

export type ThumbnailMaker = (bytes: Uint8Array) => Promise<Thumbnail | null>;

export interface StoreOptions {
	/** Makes an image's thumbnail. Default: `platformThumbnail()` (sips on macOS, none elsewhere). */
	thumbnail?: ThumbnailMaker;
	log?: (line: string) => void;
	now?: () => number;
	/** index.jsonl is rewritten with one line per item once it is this large. Default 8 MiB. */
	indexBytes?: number;
}

export interface ItemFile {
	path: string;
	contentType: ItemType;
	size: number;
}

/** An item's item.json. */
export interface ItemRecord {
	/** `<plugin>/<collection>/<item>`. */
	id: string;
	plugin: string;
	collection: { id: string; title: string };
	itemId: string;
	kind: ItemKind;
	title: string;
	/** When the page made it (ms). */
	at: number;
	/** When the store wrote it (ms). */
	storedAt: number;
	files: Array<ItemFile>;
	main?: string;
	/** Its picture, beside its files. */
	thumb?: string;
	width?: number;
	height?: number;
	sourceUrl?: string;
	meta?: Record<string, string>;
	/** The browser profile whose tab it came from. None: `default`. */
	profile?: string;
}

/** One line of index.jsonl. */
export interface IndexEntry {
	id: string;
	plugin: string;
	collection: string;
	collectionTitle: string;
	itemId: string;
	kind: ItemKind;
	title: string;
	at: number;
	storedAt: number;
	main?: string;
	profile?: string;
}

export interface ListFilter {
	plugin?: string;
	collection?: string;
	kind?: ItemKind;
	/** Only items stored at or after this (ms). */
	since?: number;
	/** Only items from this profile's tabs. */
	profile?: string;
	/** Default 50. */
	limit?: number;
}

/** An image an agent keeps: bytes it sent, under `local/<collection>/<name>`. */
export interface KeepImageArgs {
	collection: string;
	name: string;
	bytes: Uint8Array;
	title?: string;
	/** Bytes staged in pieces may be larger than bytes sent whole. */
	staged?: boolean;
}

/** An item the store refused, and why. */
export class ItemRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ItemRefused";
	}
}

const INDEX_BYTES = 8 * 1024 * 1024;
const THUMB_BYTES = 2 * 1024 * 1024;
const SIPS_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Writes `data` whole: to a temporary name first, then renamed over the file. */
async function writeWhole(path: string, data: string | Uint8Array): Promise<void> {
	const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(temporary, data, { mode: 0o600 });
	await rename(temporary, path);
}

/** A thumbnail made with macOS's own `sips`: a JPEG of at most 512 px across. Null when it cannot make one. */
export async function sipsThumbnail(bytes: Uint8Array): Promise<Thumbnail | null> {
	const size = imageSize(bytes);
	const type = localImageType(bytes);
	if (!type) return null;
	const dir = await mkdtemp(join(tmpdir(), "glasstab-thumb-"));
	try {
		const input = join(dir, `in.${LOCAL_IMAGE_EXT[type]}`);
		const output = join(dir, "out.jpg");
		await writeFile(input, bytes, { mode: 0o600 });
		await new Promise<void>(function run(done, fail) {
			execFile(
				"sips",
				["-s", "format", "jpeg", "-Z", "512", input, "--out", output],
				{ timeout: SIPS_MS },
				function finished(error) {
					if (error) fail(error);
					else done();
				},
			);
		});
		const jpeg = new Uint8Array(await readFile(output));
		const own = size ?? imageSize(jpeg);
		return own ? { jpeg, width: own.width, height: own.height } : null;
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** The thumbnail maker for a platform: sips on macOS, none elsewhere (an image is kept without one). */
export function platformThumbnail(platform: NodeJS.Platform = process.platform): ThumbnailMaker {
	if (platform === "darwin") return sipsThumbnail;
	return function none() {
		return Promise.resolve(null);
	};
}

/** A file to write: its checked name and type, and where its bytes come from. */
interface PendingFile {
	path: string;
	contentType: ItemType;
	size: number;
	bytes?: Uint8Array;
	from?: string;
}

export class ItemStore {
	private readonly log: (line: string) => void;
	private readonly now: () => number;
	private readonly thumbnail: ThumbnailMaker;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		/** `<home>/items`. */
		readonly dir: string,
		private readonly options: StoreOptions = {},
	) {
		this.log = options.log ?? console.error;
		this.now = options.now ?? Date.now;
		this.thumbnail = options.thumbnail ?? platformThumbnail();
	}

	private serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work, work);
		this.queue = next.catch(() => {});
		return next;
	}

	/** Every write so far has landed. */
	settled(): Promise<void> {
		return this.queue.then(() => {});
	}

	private itemDir(plugin: string, collection: string, itemId: string): string {
		return join(this.dir, plugin, collection, itemId);
	}

	// Writing ------------------------------------------------------------------------------------------------------

	/**
	 * Saves an item under `plugin`, from a tab in `profile`. Rejects with `ItemRefused` saying why when the item is
	 * not sound: a bad id or path, too many files, a file too large or missing.
	 */
	saveItem(plugin: string, item: CapturedItemInput, profile?: string): Promise<SavedItem> {
		const refuse = (reason: string): Promise<SavedItem> => {
			this.log(`${plugin} plugin: item not saved: ${reason}`);
			return Promise.reject(new ItemRefused(reason));
		};
		if (!isPluginId(plugin)) return refuse(`${plugin} is not a plugin id`);
		if (!isRecord(item)) return refuse("an item must be an object");
		const collection = item.collection ?? { id: "default" };
		if (!isRecord(collection) || !isCollectionId(collection.id))
			return refuse(
				"collection.id: letters, digits, _ . - only, at most 100, not starting with a dot",
			);
		const itemId = item.itemId ?? newItemId(this.now(), randomBytes(4));
		if (!isItemId(itemId))
			return refuse("itemId: letters, digits, _ . : - only, at most 128, not starting with a dot");
		if (!isItemKind(item.kind)) return refuse("kind: image, files or message");
		if (typeof item.title !== "string") return refuse("title: required text");
		if (!Array.isArray(item.files) || item.files.length === 0)
			return refuse("files: at least one file");
		if (item.files.length > ITEM_LIMITS.files) return refuse(`files: at most ${ITEM_LIMITS.files}`);
		if (item.sourceUrl !== undefined && typeof item.sourceUrl !== "string")
			return refuse("sourceUrl: must be text");
		const title = typeof collection.title === "string" ? collection.title : String(collection.id);
		return this.serial(async () => {
			const files: Array<PendingFile> = [];
			for (const f of item.files) {
				if (!isRecord(f)) throw new ItemRefused("each file must be an object");
				const path = f.path;
				if (!isItemPath(path) || RESERVED_ITEM_PATHS.has(path))
					throw new ItemRefused(`${String(path)}: not a plain path inside the item`);
				if (
					files.some(function same(g) {
						return g.path === path;
					})
				)
					throw new ItemRefused(`${path}: given twice`);
				const contentType = itemTypeFor(
					path,
					typeof f.contentType === "string" ? f.contentType : undefined,
				);
				if ("bytes" in f && f.bytes instanceof Uint8Array)
					files.push({ path, contentType, size: f.bytes.length, bytes: f.bytes });
				else if ("text" in f && typeof f.text === "string") {
					const bytes = new TextEncoder().encode(f.text);
					files.push({ path, contentType, size: bytes.length, bytes });
				} else if ("file" in f && typeof f.file === "string") {
					const size = await stat(f.file).then(
						(s) => (s.isFile() ? s.size : -1),
						() => -1,
					);
					if (size < 0) throw new ItemRefused(`${path}: ${f.file} is not a file`);
					files.push({ path, contentType, size, from: f.file });
				} else throw new ItemRefused(`${path}: give bytes, text or file`);
				const last = files.at(-1) as PendingFile;
				if (last.size > ITEM_LIMITS.file)
					throw new ItemRefused(`${path} is ${last.size} bytes, over ${ITEM_LIMITS.file}`);
			}
			const total = files.reduce((n, f) => n + f.size, 0);
			if (total > ITEM_LIMITS.item)
				throw new ItemRefused(`the item is ${total} bytes, over ${ITEM_LIMITS.item}`);
			if (
				item.main !== undefined &&
				!files.some(function main(f) {
					return f.path === item.main;
				})
			)
				throw new ItemRefused(`main ${String(item.main)} is not one of its files`);
			return this.write({
				plugin,
				collection: { id: collection.id, title: title.slice(0, ITEM_LIMITS.collectionTitle) },
				itemId,
				kind: item.kind,
				title: item.title.slice(0, ITEM_LIMITS.title),
				at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : this.now(),
				files,
				...(item.main !== undefined ? { main: item.main } : {}),
				...(item.sourceUrl ? { sourceUrl: item.sourceUrl.slice(0, ITEM_LIMITS.sourceUrl) } : {}),
				...(item.meta ? { meta: boundedMeta(item.meta) } : {}),
				...(profile && profile !== DEFAULT_PROFILE ? { profile } : {}),
			});
		}).catch((error: unknown) => {
			if (error instanceof ItemRefused)
				this.log(`${plugin} plugin: item not saved: ${error.message}`);
			throw error;
		});
	}

	/**
	 * Keeps an image an agent sent, as `local/<collection>/<name>`: a PNG, JPEG or WebP, by its bytes. Saving the
	 * same name again replaces it.
	 */
	keepImage(args: KeepImageArgs): Promise<SavedItem> {
		if (!isLocalSegment(args.collection))
			return Promise.reject(new ItemRefused(`collection: ${LOCAL_SEGMENT_RULE}`));
		if (!isLocalSegment(args.name))
			return Promise.reject(new ItemRefused(`name: ${LOCAL_SEGMENT_RULE}`));
		const type = localImageType(args.bytes);
		if (!type)
			return Promise.reject(new ItemRefused("the bytes are not a PNG, JPEG or WebP image"));
		const max = args.staged ? LOCAL_IMAGE_LIMITS.staged : LOCAL_IMAGE_LIMITS.inline;
		if (args.bytes.length > max)
			return Promise.reject(new ItemRefused(`the image is over ${max} bytes`));
		const path = `image.${LOCAL_IMAGE_EXT[type]}`;
		return this.saveItem(LOCAL_PLUGIN, {
			collection: { id: args.collection, title: args.collection },
			itemId: args.name,
			kind: "image",
			title: args.title ?? args.name,
			files: [{ path, contentType: type, bytes: args.bytes }],
			main: path,
			meta: { source: "keep_image" },
		});
	}

	/** Writes an item's files, its picture, its item.json and its index line. Inside `serial`. */
	private async write(item: {
		plugin: string;
		collection: { id: string; title: string };
		itemId: string;
		kind: ItemKind;
		title: string;
		at: number;
		files: Array<PendingFile>;
		main?: string;
		sourceUrl?: string;
		meta?: Record<string, string>;
		profile?: string;
	}): Promise<SavedItem> {
		const dir = this.itemDir(item.plugin, item.collection.id, item.itemId);
		const id = `${item.plugin}/${item.collection.id}/${item.itemId}`;
		// A write replaces the item whole: no file of an earlier write stays behind.
		await rm(dir, { recursive: true, force: true });
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const files: Array<ItemFile> = [];
		for (const f of item.files) {
			const path = join(dir, f.path);
			await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
			if (f.bytes) await writeWhole(path, f.bytes);
			else if (f.from) await copyFile(f.from, path);
			files.push({ path: f.path, contentType: f.contentType, size: (await stat(path)).size });
		}
		let thumb: Thumbnail | null = null;
		let width: number | undefined;
		let height: number | undefined;
		const main = files.find((f) => f.path === item.main);
		if (main && isImageType(main.contentType)) {
			const bytes = new Uint8Array(await readFile(join(dir, main.path)));
			const size = imageSize(bytes);
			thumb = await this.thumbnail(bytes).catch(() => null);
			if (thumb && thumb.jpeg.length > THUMB_BYTES) thumb = null;
			width = size?.width ?? thumb?.width;
			height = size?.height ?? thumb?.height;
		}
		if (thumb) await writeWhole(join(dir, "thumb.jpg"), thumb.jpeg);
		const record: ItemRecord = {
			id,
			plugin: item.plugin,
			collection: item.collection,
			itemId: item.itemId,
			kind: item.kind,
			title: item.title,
			at: item.at,
			storedAt: this.now(),
			files,
			...(item.main !== undefined ? { main: item.main } : {}),
			...(thumb ? { thumb: "thumb.jpg" } : {}),
			...(width ? { width } : {}),
			...(height ? { height } : {}),
			...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
			...(item.meta ? { meta: item.meta } : {}),
			...(item.profile ? { profile: item.profile } : {}),
		};
		await writeWhole(join(dir, "item.json"), JSON.stringify(record, null, "\t"));
		await this.index(record);
		return { id, dir, files: files.map((f) => ({ ...f })) };
	}

	private async index(record: ItemRecord): Promise<void> {
		const entry: IndexEntry = {
			id: record.id,
			plugin: record.plugin,
			collection: record.collection.id,
			collectionTitle: record.collection.title,
			itemId: record.itemId,
			kind: record.kind,
			title: record.title,
			at: record.at,
			storedAt: record.storedAt,
			...(record.main !== undefined ? { main: record.main } : {}),
			...(record.profile ? { profile: record.profile } : {}),
		};
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const index = join(this.dir, "index.jsonl");
		await appendFile(index, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		// Each write adds a line: once large, it is rewritten with the newest line of each item.
		if ((await stat(index)).size > (this.options.indexBytes ?? INDEX_BYTES)) {
			const lines = this.entries()
				.reverse()
				.map((e) => `${JSON.stringify(e)}\n`);
			await writeWhole(index, lines.join(""));
		}
	}

	// Reading ------------------------------------------------------------------------------------------------------

	/** Every item in the index, the newest write of each, newest first. */
	private entries(): Array<IndexEntry> {
		let text = "";
		try {
			text = readFileSync(join(this.dir, "index.jsonl"), "utf8");
		} catch {
			return [];
		}
		const byId = new Map<string, IndexEntry>();
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const entry: unknown = JSON.parse(line);
				if (isRecord(entry) && isStoreItemId(entry.id)) {
					byId.delete(entry.id);
					byId.set(entry.id, entry as unknown as IndexEntry);
				}
			} catch {
				// A torn line (a crash mid-write) is skipped.
			}
		}
		return [...byId.values()].reverse().sort((a, b) => b.storedAt - a.storedAt);
	}

	/** Items, newest first. */
	listItems(filter: ListFilter = {}): Array<IndexEntry> {
		return this.entries()
			.filter(
				(e) =>
					(!filter.plugin || e.plugin === filter.plugin) &&
					(!filter.collection || e.collection === filter.collection) &&
					(!filter.kind || e.kind === filter.kind) &&
					(filter.since === undefined || e.storedAt >= filter.since) &&
					(!filter.profile || (e.profile ?? DEFAULT_PROFILE) === filter.profile),
			)
			.slice(0, Math.max(0, filter.limit ?? 50));
	}

	/** An item by its id, `<plugin>/<collection>/<item>`, and the folder its files are in. Null: none. */
	readItem(id: string): { record: ItemRecord; dir: string } | null {
		// A disk that ignores case would read local/a/B as local/a/b, which is another id.
		if (!isStoreItemId(id) || isUppercaseLocalId(id)) return null;
		const [plugin = "", collection = "", itemId = ""] = id.split("/");
		const dir = this.itemDir(plugin, collection, itemId);
		try {
			const record: unknown = JSON.parse(readFileSync(join(dir, "item.json"), "utf8"));
			return isRecord(record) && record.id === id
				? { record: record as unknown as ItemRecord, dir }
				: null;
		} catch {
			return null;
		}
	}

	/** One of an item's files on disk, by the item's id and the file's path. Null: no such item or file. */
	filePath(id: string, path: string): string | null {
		const found = this.readItem(id);
		if (!found || !isItemPath(path)) return null;
		const file = found.record.files.find((f) => f.path === path);
		return file ? join(found.dir, file.path) : null;
	}

	/** An image item's main file on disk. Null: no such item, or not an image. */
	imagePath(id: string): string | null {
		const found = this.readItem(id);
		const main = found?.record.files.find((f) => f.path === found.record.main);
		return found && main && isImageType(main.contentType) ? join(found.dir, main.path) : null;
	}
}
