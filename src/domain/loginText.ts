// Taking a login's values out of text (a plugin that signs in with values it was given): each value as it is, and
// as a page or a log may have written it: URL-encoded (`encodeURIComponent`, upper- or lower-case hex), form-encoded
// (`URLSearchParams`: a space as `+`, `!` as `%21`…), JSON-escaped (with `\/` and `\u0026`-style escapes too, and
// escaped twice) and as HTML text. A username (an email) is matched in any case. Pure.
//
// Redact the whole text first, and cut it after: a value split by a cut is not found.

/** Shorter values are not taken out: they would match too much, and say little. */
export const REDACT_MIN = 4;
export const REDACTED = "[login]";

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The forms a value may be written in, longest first, so a longer form is taken out whole. */
export function loginForms(value: string): Array<string> {
	const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase());
	const url = encodeURIComponent(value);
	const form = new URLSearchParams({ v: value }).toString().slice(2);
	const json = JSON.stringify(value).slice(1, -1);
	const html = value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
	const forms = new Set([
		value,
		url,
		lowerHex(url),
		form,
		lowerHex(form),
		json,
		// Escapes some JSON writers add: `/` as `\/`, and `<`, `>`, `&`, `'` as `\u003c`…
		json.replace(/\//g, "\\/"),
		json.replace(/[<>&']/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
		// JSON inside a JSON string.
		JSON.stringify(json).slice(1, -1),
		html,
		html.replace(/'/g, "&#39;"),
		html.replace(/'/g, "&#x27;"),
	]);
	return [...forms].filter((f) => f.length >= REDACT_MIN).sort((a, b) => b.length - a.length);
}

/** A matcher of every form of the values: usernames in any case, passwords exactly. Null: nothing to match. */
export function loginMatcher(values: {
	usernames: Iterable<string>;
	passwords: Iterable<string>;
}): { exact: RegExp | null; anyCase: RegExp | null } {
	function regExpOf(list: Iterable<string>, flags: string): RegExp | null {
		const forms = [
			...new Set([...list].flatMap((v) => (v.length >= REDACT_MIN ? loginForms(v) : []))),
		]
			.sort((a, b) => b.length - a.length)
			.map(escapeRegExp);
		return forms.length ? new RegExp(forms.join("|"), flags) : null;
	}
	return { exact: regExpOf(values.passwords, "g"), anyCase: regExpOf(values.usernames, "gi") };
}

/** `text` with every form of the values taken out. */
export function redactLogin(
	text: string,
	matcher: { exact: RegExp | null; anyCase: RegExp | null },
): string {
	let out = text;
	if (matcher.exact) out = out.replace(matcher.exact, REDACTED);
	if (matcher.anyCase) out = out.replace(matcher.anyCase, REDACTED);
	return out;
}
