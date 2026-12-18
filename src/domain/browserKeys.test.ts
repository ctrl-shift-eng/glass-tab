import assert from "node:assert/strict";
import { test } from "node:test";
import { keyEvents, parseKeyCombo } from "./browserKeys.js";
import { matchObject } from "./match.test.js";

test("named keys, characters and modifiers", () => {
	assert.deepEqual(parseKeyCombo("Enter", false), {
		modifiers: 0,
		key: "Enter",
		code: "Enter",
		keyCode: 13,
		text: "\r",
	});
	assert.deepEqual(parseKeyCombo("Shift+Tab", false), {
		modifiers: 8,
		key: "Tab",
		code: "Tab",
		keyCode: 9,
	});
	assert.deepEqual(parseKeyCombo("a", false), {
		modifiers: 0,
		key: "a",
		code: "KeyA",
		keyCode: 65,
		text: "a",
	});
	matchObject(parseKeyCombo("Shift+a", false), { modifiers: 8, text: "A" });
	// Control+A selects; it types nothing.
	assert.deepEqual(parseKeyCombo("Control+a", false), {
		modifiers: 2,
		key: "a",
		code: "KeyA",
		keyCode: 65,
	});
	matchObject(parseKeyCombo("Ctrl+Shift+F5", false), {
		modifiers: 10,
		key: "F5",
		keyCode: 116,
	});
	matchObject(parseKeyCombo("Control++", false), { modifiers: 2, key: "+" });
});

test("macOS shortcuts carry their editing command", () => {
	matchObject(parseKeyCombo("Meta+a", true), { modifiers: 4, commands: ["selectAll"] });
	matchObject(parseKeyCombo("Meta+v", true), { commands: ["paste"] });
	assert.ok(!("commands" in parseKeyCombo("Control+a", true)));
	assert.ok(!("commands" in parseKeyCombo("Meta+a", false)));
});

test("unknown keys and modifiers are refused with a reason", () => {
	assert.deepEqual(parseKeyCombo("Hyper+a", false), {
		error: `unknown modifier "Hyper" (Alt, Control, Meta, Shift)`,
	});
	assert.deepEqual(parseKeyCombo("Banana", false), { error: `unknown key "Banana"` });
	assert.deepEqual(parseKeyCombo("", false), { error: `no key in ""` });
});

test("a stroke's key events hold and let go of its modifiers in order", () => {
	const stroke = parseKeyCombo("Control+Shift+Tab", false);
	if ("error" in stroke) throw new Error(stroke.error);
	const events = keyEvents(stroke);
	assert.deepEqual(
		events.map((e) => [e.type, e.key, e.modifiers]),
		[
			["rawKeyDown", "Control", 2],
			["rawKeyDown", "Shift", 10],
			["rawKeyDown", "Tab", 10],
			["keyUp", "Tab", 10],
			["keyUp", "Shift", 2],
			["keyUp", "Control", 0],
		],
	);
	const typed = parseKeyCombo("a", false);
	if ("error" in typed) throw new Error(typed.error);
	const [down] = keyEvents(typed);
	assert.equal(down?.type, "keyDown");
	assert.equal(down?.text, "a");
});
