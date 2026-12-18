// A small zip reader and extractor in plain Node (node:zlib), for Chrome for Testing archives on machines without
// `unzip`. Stored and deflated entries, Zip64, Unix modes (executables stay executable) and symbolic links (a
// macOS app bundle has them). Every path is checked to stay inside the destination: an entry named `../x`, an
// absolute name, or a link pointing outside is refused.

import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { isPathInside } from "../domain/browser.js";

export class ZipError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ZipError";
	}
}

export interface ZipEntry {
	name: string;
	method: number;
	crc32: number;
	compressedSize: number;
	size: number;
	localOffset: number;
	/** Unix mode bits (type and permissions), or 0 when the archive was not made on Unix. */
	mode: number;
	directory: boolean;
	symlink: boolean;
}

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

let CRC_TABLE: Uint32Array | null = null;

/** CRC-32 (IEEE), as zip uses it. */
export function crc32(data: Uint8Array): number {
	if (!CRC_TABLE) {
		CRC_TABLE = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			CRC_TABLE[n] = c >>> 0;
		}
	}
	let crc = 0xffffffff;
	for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

function u64(buf: Buffer, at: number): number {
	const value = buf.readBigUInt64LE(at);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError("zip64 value too large");
	return Number(value);
}

function findEnd(buf: Buffer): number {
	const stop = Math.max(0, buf.length - 22 - 0xffff);
	for (let i = buf.length - 22; i >= stop; i--) if (buf.readUInt32LE(i) === EOCD) return i;
	throw new ZipError("not a zip archive (no end of central directory)");
}

/** The entries of a zip archive held in memory. */
export function readZipEntries(buf: Buffer): Array<ZipEntry> {
	const end = findEnd(buf);
	let count = buf.readUInt16LE(end + 10);
	let offset = buf.readUInt32LE(end + 16);
	if (count === 0xffff || offset === 0xffffffff) {
		const locator = end - 20;
		if (locator < 0 || buf.readUInt32LE(locator) !== EOCD64_LOCATOR)
			throw new ZipError("zip64 archive without its locator");
		const record = u64(buf, locator + 8);
		if (buf.readUInt32LE(record) !== EOCD64) throw new ZipError("zip64 end record missing");
		count = u64(buf, record + 32);
		offset = u64(buf, record + 48);
	}
	const entries: Array<ZipEntry> = [];
	let at = offset;
	for (let i = 0; i < count; i++) {
		if (at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL)
			throw new ZipError("bad central directory entry");
		const madeBy = buf.readUInt16LE(at + 4);
		const flags = buf.readUInt16LE(at + 8);
		const method = buf.readUInt16LE(at + 10);
		const crc = buf.readUInt32LE(at + 16);
		let compressedSize = buf.readUInt32LE(at + 20);
		let size = buf.readUInt32LE(at + 24);
		const nameLength = buf.readUInt16LE(at + 28);
		const extraLength = buf.readUInt16LE(at + 30);
		const commentLength = buf.readUInt16LE(at + 32);
		const external = buf.readUInt32LE(at + 38);
		let localOffset = buf.readUInt32LE(at + 42);
		const name = buf.toString(flags & 0x800 ? "utf8" : "latin1", at + 46, at + 46 + nameLength);
		const extraStart = at + 46 + nameLength;
		let x = extraStart;
		while (x + 4 <= extraStart + extraLength) {
			const tag = buf.readUInt16LE(x);
			const length = buf.readUInt16LE(x + 2);
			if (tag === 0x0001) {
				let y = x + 4;
				if (size === 0xffffffff) {
					size = u64(buf, y);
					y += 8;
				}
				if (compressedSize === 0xffffffff) {
					compressedSize = u64(buf, y);
					y += 8;
				}
				if (localOffset === 0xffffffff) localOffset = u64(buf, y);
			}
			x += 4 + length;
		}
		const mode = madeBy >> 8 === 3 ? external >>> 16 : 0;
		const directory = name.endsWith("/") || (mode & S_IFMT) === S_IFDIR;
		entries.push({
			name,
			method,
			crc32: crc,
			compressedSize,
			size,
			localOffset,
			mode,
			directory,
			symlink: (mode & S_IFMT) === S_IFLNK,
		});
		at = extraStart + extraLength + commentLength;
	}
	return entries;
}

/** The bytes of one entry, inflated and checked against its CRC. */
export function entryData(buf: Buffer, entry: ZipEntry): Buffer {
	const at = entry.localOffset;
	if (buf.readUInt32LE(at) !== LOCAL) throw new ZipError(`${entry.name}: bad local header`);
	const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
	const raw = buf.subarray(start, start + entry.compressedSize);
	let data: Buffer;
	if (entry.method === 0) data = Buffer.from(raw);
	else if (entry.method === 8) data = inflateRawSync(raw);
	else throw new ZipError(`${entry.name}: unsupported compression method ${entry.method}`);
	if (data.length !== entry.size || crc32(data) !== entry.crc32)
		throw new ZipError(`${entry.name}: corrupt data (size or CRC mismatch)`);
	return data;
}

/** The safe path for an entry under `dest`; throws for one that would land outside. */
function targetOf(dest: string, name: string): string {
	const clean = name.replace(/\\/g, "/");
	if (isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split("/").includes(".."))
		throw new ZipError(`refusing entry outside the destination: ${name}`);
	const path = resolve(dest, clean);
	if (!isPathInside(dest, path))
		throw new ZipError(`refusing entry outside the destination: ${name}`);
	return path;
}

/**
 * Extracts a zip file into `dest` (made if missing). Directories first, then files with their Unix permissions,
 * then symbolic links, so no file is written through a link. Answers the number of entries written.
 */
export function extractZip(zipPath: string, dest: string): number {
	const root = resolve(dest);
	mkdirSync(root, { recursive: true });
	const buf = readFileSync(zipPath);
	const entries = readZipEntries(buf);
	const links: Array<{ path: string; target: string; name: string }> = [];
	let written = 0;
	for (const entry of entries) {
		const path = targetOf(root, entry.name);
		if (entry.directory) {
			mkdirSync(path, { recursive: true, mode: entry.mode & 0o777 || 0o755 });
			written++;
			continue;
		}
		const data = entryData(buf, entry);
		if (entry.symlink) {
			links.push({ path, target: data.toString("utf8"), name: entry.name });
			continue;
		}
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data, { mode: entry.mode & 0o777 || 0o644 });
		written++;
	}
	for (const link of links) {
		if (isAbsolute(link.target) || !isPathInside(root, resolve(dirname(link.path), link.target)))
			throw new ZipError(`refusing link outside the destination: ${link.name}`);
		mkdirSync(dirname(link.path), { recursive: true });
		symlinkSync(link.target, link.path);
		written++;
	}
	return written;
}

/** Joins zip-style forward-slash segments into a local path under `root`. */
export function zipPath(root: string, relativePath: string): string {
	return join(root, ...relativePath.split("/"));
}
