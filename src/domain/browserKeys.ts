// Key names, as an agent writes them for `browser_action` (`press`), turned into what the
// Chrome DevTools Protocol's `Input.dispatchKeyEvent` needs. Pure.
//
// `Enter`, `Tab`, `Shift+Tab`, `Control+A`, `Meta+K`, `ArrowDown`, `a`, `F5`. Modifiers
// are Alt, Control, Meta and Shift (`Ctrl`, `Cmd`, `Option` too), joined by `+`.

export type KeyStroke = {
	/** CDP's modifier bits: Alt 1, Control 2, Meta 4, Shift 8. */
	modifiers: number;
	key: string;
	code: string;
	keyCode: number;
	/** What the key types, when it types something and no modifier other than Shift is held. */
	text?: string;
	/** Editing commands macOS runs for the shortcut (Chromium does not run them for synthetic keys). */
	commands?: Array<string>;
};

const MODIFIERS: Record<string, number> = {
	alt: 1,
	option: 1,
	control: 2,
	ctrl: 2,
	meta: 4,
	cmd: 4,
	command: 4,
	shift: 8,
};

type Def = { key: string; code: string; keyCode: number; text?: string };
const NAMED: Record<string, Def> = {
	enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
	tab: { key: "Tab", code: "Tab", keyCode: 9 },
	escape: { key: "Escape", code: "Escape", keyCode: 27 },
	esc: { key: "Escape", code: "Escape", keyCode: 27 },
	backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
	delete: { key: "Delete", code: "Delete", keyCode: 46 },
	space: { key: " ", code: "Space", keyCode: 32, text: " " },
	arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
	arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
	arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
	arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
	home: { key: "Home", code: "Home", keyCode: 36 },
	end: { key: "End", code: "End", keyCode: 35 },
	pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
	pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
	insert: { key: "Insert", code: "Insert", keyCode: 45 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

const PUNCTUATION: Record<string, [code: string, keyCode: number]> = {
	"-": ["Minus", 189],
	"=": ["Equal", 187],
	"+": ["Equal", 187],
	"[": ["BracketLeft", 219],
	"]": ["BracketRight", 221],
	"\\": ["Backslash", 220],
	";": ["Semicolon", 186],
	"'": ["Quote", 222],
	",": ["Comma", 188],
	".": ["Period", 190],
	"/": ["Slash", 191],
	"`": ["Backquote", 192],
};

/** One printable character as a key. Null: not one this table knows. */
export function charKey(ch: string): Def | null {
	if (ch.length !== 1) return null;
	if (/[a-z]/i.test(ch))
		return {
			key: ch,
			code: `Key${ch.toUpperCase()}`,
			keyCode: ch.toUpperCase().charCodeAt(0),
			text: ch,
		};
	if (/[0-9]/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
	if (ch === " ") return NAMED.space as Def;
	const p = PUNCTUATION[ch];
	return p ? { key: ch, code: p[0], keyCode: p[1], text: ch } : null;
}

const MAC_COMMANDS: Record<string, string> = {
	a: "selectAll",
	c: "copy",
	x: "cut",
	v: "paste",
	z: "undo",
};

/** A key combination, or null and why not. `mac`: the host is macOS, where Meta is the shortcut key. */
export function parseKeyCombo(combo: string, mac: boolean): KeyStroke | { error: string } {
	const parts = combo.split("+");
	// "Control++" is Control and the plus key.
	if (combo.endsWith("++")) parts.splice(parts.length - 2, 2, "+");
	const last = parts.pop();
	if (last === undefined || last === "") return { error: `no key in "${combo}"` };
	let modifiers = 0;
	for (const m of parts) {
		const bit = MODIFIERS[m.toLowerCase()];
		if (bit === undefined) return { error: `unknown modifier "${m}" (Alt, Control, Meta, Shift)` };
		modifiers |= bit;
	}
	const def = NAMED[last.toLowerCase()] ?? charKey(last);
	if (!def) return { error: `unknown key "${last}"` };
	const stroke: KeyStroke = { modifiers, key: def.key, code: def.code, keyCode: def.keyCode };
	// Only Shift may be held for the key to type: Control+A selects, it does not type "a".
	if (def.text !== undefined && (modifiers & ~8) === 0)
		stroke.text = modifiers & 8 && def.text.length === 1 ? def.text.toUpperCase() : def.text;
	const shortcut = mac ? 4 : 2;
	const command = MAC_COMMANDS[def.key.toLowerCase()];
	if (mac && command && modifiers === shortcut) stroke.commands = [command];
	return stroke;
}

/** The key events one stroke is: modifiers down, the key, the key up, modifiers up. */
export function keyEvents(stroke: KeyStroke): Array<Record<string, unknown>> {
	const held = (
		[
			["Alt", "AltLeft", 18, 1],
			["Control", "ControlLeft", 17, 2],
			["Meta", "MetaLeft", 91, 4],
			["Shift", "ShiftLeft", 16, 8],
		] as const
	).filter(function isHeld([, , , bit]) {
		return (stroke.modifiers & bit) !== 0;
	});
	const out: Array<Record<string, unknown>> = [];
	let mods = 0;
	for (const [key, code, keyCode, bit] of held) {
		mods |= bit;
		out.push({ type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers: mods });
	}
	out.push({
		type: stroke.text ? "keyDown" : "rawKeyDown",
		key: stroke.key,
		code: stroke.code,
		windowsVirtualKeyCode: stroke.keyCode,
		modifiers: stroke.modifiers,
		...(stroke.text ? { text: stroke.text, unmodifiedText: stroke.text } : {}),
		...(stroke.commands ? { commands: stroke.commands } : {}),
	});
	out.push({
		type: "keyUp",
		key: stroke.key,
		code: stroke.code,
		windowsVirtualKeyCode: stroke.keyCode,
		modifiers: stroke.modifiers,
	});
	for (const [key, code, keyCode, bit] of [...held].reverse()) {
		mods &= ~bit;
		out.push({ type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers: mods });
	}
	return out;
}
