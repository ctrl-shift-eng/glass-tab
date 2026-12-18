import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isBase64,
	isLocalSegment,
	isUppercaseLocalId,
	LOCAL_IMAGE_LIMITS,
	localImageType,
} from "./localImage.js";

test("an image's type comes from its signature: PNG, JPEG or WebP, nothing else", () => {
	assert.equal(
		localImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])),
		"image/png",
	);
	assert.equal(localImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
	assert.equal(localImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
	// A PNG's name is not a PNG: cut short, a GIF, a RIFF that is no WebP, text, nothing.
	assert.equal(localImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), null);
	assert.equal(localImageType(new TextEncoder().encode("GIF89a")), null);
	assert.equal(localImageType(new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt ")), null);
	assert.equal(localImageType(new TextEncoder().encode("<svg></svg>")), null);
	assert.equal(localImageType(new Uint8Array(0)), null);
});

test("a name or collection is one plain lowercase folder name: no path, no dot first", () => {
	for (const ok of ["front", "knight-01", "a_b.c", "0"]) assert.equal(isLocalSegment(ok), true);
	for (const bad of [
		// The disk ignores case: Front and front would be one folder.
		"Front",
		"A_b.c",
		"FRONT",
		".",
		"..",
		".hidden",
		"a/b",
		"../x",
		"a\\b",
		"",
		"a b",
		"a:b",
		"x".repeat(101),
	])
		assert.equal(isLocalSegment(bad), false);
});

test("base64 is strict, and the limits sit within the store's", () => {
	assert.equal(isBase64(Buffer.from("hello").toString("base64")), true);
	assert.equal(isBase64("aGVsbG8"), false);
	assert.equal(isBase64("aGVs bG8="), false);
	assert.equal(isBase64("aGVs-G8="), false);
	assert.equal(LOCAL_IMAGE_LIMITS.inline, 4 * 1024 * 1024);
	assert.equal(LOCAL_IMAGE_LIMITS.staged, 64 * 1024 * 1024);
});

test("an uppercase local id is told apart; other plugins' ids and lowercase local ones are not", () => {
	for (const id of ["local/case/Front", "local/Case/front", "local/Case"])
		assert.equal(isUppercaseLocalId(id), true);
	for (const id of ["local/case/front", "local/case", "site/conv/file-AbC", "shop/P1/Op"])
		assert.equal(isUppercaseLocalId(id), false);
});
