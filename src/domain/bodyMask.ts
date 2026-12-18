// Masking of captured network and log data: request and response bodies, URLs and headers. Pure.
//
// GlassTab keeps what a page's API answered so an agent can read it later. It must never keep what would let
// someone act as the person: tokens, passwords, keys, cookies, signatures. JSON is masked by key at any depth;
// text by shape (a bearer token, a JWT, a "key": "value" pair); form fields by name; URLs by their secret query
// and fragment parameters and any user and password before the host; headers by name.
//
// A body is masked whole and cut after: a cut would hide a secret's key from the mask. JSON that does not parse,
// a body too large to mask whole, and HTML or XML (too many shapes to mask by rule) are refused with a reason.

import { REDACTED } from "./browser.js";

/**
 * How a body is kept: parsed and masked as JSON, as form fields, or as text. `markup` (HTML, XML) is named so a
 * caller can say it saw one, and is never kept.
 */
export type BodyKind = "json" | "form" | "text" | "markup";

/** The longest body masked: one longer is not kept. */
export const MASK_MAX = 8 * 1024 * 1024;

/** A body as it is kept. */
export interface MaskedBody {
	text: string;
	kind: BodyKind;
	/** The body was longer than the limit and is cut. */
	truncated: boolean;
	/** Values masked. */
	masked: number;
}

/** A body that is not kept, and why. */
export interface RefusedBody {
	refused: string;
}

/** A counter of masked values, shared across calls. */
export interface MaskCount {
	masked: number;
}

/** The body's MIME type, from a `Content-Type`: lower case, without parameters. */
export function mimeOf(contentType: string): string {
	return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * Which bodies are looked at: JSON, plain text, CSV and form fields are kept; HTML and XML are named and not
 * kept. Not images, fonts, media, wasm, CSS or scripts. Null: not looked at.
 */
export function bodyKind(contentType: string): BodyKind | null {
	const mime = mimeOf(contentType);
	if (
		mime === "application/json" ||
		mime.endsWith("+json") ||
		mime === "application/x-ndjson" ||
		mime === "application/ndjson" ||
		mime === "text/json"
	)
		return "json";
	if (mime === "application/x-www-form-urlencoded") return "form";
	if (mime === "text/plain" || mime === "text/csv") return "text";
	if (
		mime === "text/html" ||
		mime === "application/xhtml+xml" ||
		mime === "text/xml" ||
		mime === "application/xml" ||
		mime.endsWith("+xml")
	)
		return "markup";
	return null;
}

// Secret names -------------------------------------------------------------------------------------------------

/** Names that are secrets whole, once lower-cased and stripped of `_`, `-` and the like. */
const SECRET_NAMES = new Set([
	"auth",
	"authorization",
	"proxyauthorization",
	"cookie",
	"cookies",
	"setcookie",
	"session",
	"sessionid",
	"sid",
	"jwt",
	"pass",
	"pw",
	"passphrase",
	"signature",
	"sig",
	"credential",
	"credentials",
	"otp",
	"pin",
	"passcode",
	"pwd",
	"passwd",
	"privatekey",
	"accesskey",
	"hmac",
	"bearer",
	"csrf",
	"xsrf",
	"csrftoken",
	"xsrftoken",
]);

/** Ends of names that are secrets: `access_token`, `refreshToken`, `client_secret`, `x-api-key`. */
const SECRET_ENDS = [
	"token",
	"secret",
	"password",
	"apikey",
	"signature",
	"sessionid",
	"credential",
	"credentials",
	"privatekey",
	"accesskeyid",
	"cookie",
];

function squash(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** A JSON key, form field or header whose value is a secret. `max_tokens` and `token_type` are not. */
export function isSecretName(name: string): boolean {
	const n = squash(name);
	if (!n) return false;
	// A cloud key pair by its short names: `sts_ak` and `sts_sk`, `ak` and `sk`.
	if (/(?:^|[_.-])(?:ak|sk)$/i.test(name)) return true;
	if (SECRET_NAMES.has(n)) return true;
	if (n.includes("password") || n.includes("secret")) return true;
	return SECRET_ENDS.some(function endsWith(end) {
		return n.endsWith(end);
	});
}

/** Query parameters of a signed or credentialed URL. Matched whole, ignoring case. */
const SECRET_PARAMS = [
	"x-amz-signature",
	"x-amz-credential",
	"x-amz-security-token",
	"x-goog-signature",
	"x-goog-credential",
	"signature",
	"sig",
	"token",
	"access_token",
	"id_token",
	"refresh_token",
	"auth",
	"key",
	"api_key",
	"apikey",
	"policy",
	"hmac",
	"code",
	"client_secret",
	"password",
	"session",
	"sessionid",
	"jwt",
];

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
}

const PARAM = new RegExp(
	`(\\?|&amp;|&|#)(${SECRET_PARAMS.map(escapeRegExp).join("|")})=([^&#\\s"'<>\\\\]*)`,
	"gi",
);
const JWT = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g;
const BEARER = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
/** A `"key":` in text, before its value: JSON inside HTML, or JSON cut short. */
const KEY = /"([A-Za-z0-9_$.-]{1,64})"\s*:\s*/g;

/**
 * Where a JSON value that starts at `i` ends: a string to its closing quote (or the end of a text cut short), a
 * number to its last digit. -1: neither. Scanned by hand: a regex repeating a group over a long string runs out
 * of stack.
 */
function valueEnd(text: string, i: number): number {
	if (text[i] === '"') {
		let j = i + 1;
		while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
		return Math.min(j + 1, text.length);
	}
	const m = /^-?\d+(?:\.\d+)?/.exec(text.slice(i, i + 40));
	return m ? i + m[0].length : -1;
}

/** Secret `"key": value` pairs in text (a password, a PIN), their values masked. */
function maskPairs(text: string, n: MaskCount): string {
	let out = "";
	let from = 0;
	const key = new RegExp(KEY.source, "g");
	for (let m = key.exec(text); m; m = key.exec(text)) {
		const start = key.lastIndex;
		if (!isSecretName(m[1] ?? "")) continue;
		const end = valueEnd(text, start);
		const value = text.slice(start, end);
		if (end < 0 || value === '""' || value === `"${REDACTED}"`) continue;
		n.masked++;
		out += `${text.slice(from, start)}"${REDACTED}"`;
		from = end;
		key.lastIndex = end;
	}
	return out + text.slice(from);
}

/**
 * Text with secrets masked by their shape: `?token=` and `X-Amz-Signature=` in URLs, JWTs, `Bearer ...`, and
 * secret `"key": value` pairs. What is not a secret is left as it was. `n` counts what was masked.
 */
export function maskText(text: string, n: MaskCount = { masked: 0 }): string {
	function hit(): string {
		n.masked++;
		return REDACTED;
	}
	return maskPairs(text, n)
		.replace(JWT, hit)
		.replace(BEARER, function bearer(_whole: string, scheme: string, space: string) {
			return `${scheme}${space}${hit()}`;
		})
		.replace(PARAM, function param(whole: string, sep: string, name: string, value: string) {
			return value && value !== REDACTED ? `${sep}${name}=${hit()}` : whole;
		});
}

/**
 * A parsed JSON value with secrets masked: the value of a secret key, at any depth (an object or array under one
 * keeps its shape, every string and number in it masked), and every other string as `maskText` masks it.
 */
export function maskJson(value: unknown, n: MaskCount = { masked: 0 }, secret = false): unknown {
	if (typeof value === "string") {
		if (secret && value !== "") {
			n.masked++;
			return REDACTED;
		}
		return maskText(value, n);
	}
	if (typeof value === "number" && secret) {
		n.masked++;
		return REDACTED;
	}
	if (Array.isArray(value))
		return value.map(function item(v: unknown) {
			return maskJson(v, n, secret);
		});
	if (value && typeof value === "object")
		// Own properties, as parsed: a key named `__proto__` stays a key.
		return Object.fromEntries(
			Object.entries(value).map(function entry([k, v]) {
				return [k, maskJson(v, n, secret || isSecretName(k))];
			}),
		);
	return value;
}

function safeDecode(text: string): string {
	try {
		return decodeURIComponent(text.replace(/\+/g, " "));
	} catch {
		return text;
	}
}

/** A field's value masked as text: written back as it came when nothing in it was a secret. */
function encodeMasked(decoded: string, raw: string, n: MaskCount): string {
	const before = n.masked;
	const masked = maskText(decoded, n);
	return n.masked === before ? raw : encodeURIComponent(masked);
}

/** Form fields (`a=1&password=x`) with secret fields masked, and the rest as text. */
export function maskForm(text: string, n: MaskCount = { masked: 0 }): string {
	return text
		.split("&")
		.map(function field(part) {
			const eq = part.indexOf("=");
			if (eq < 0) return maskText(part, n);
			const name = safeDecode(part.slice(0, eq));
			if (isSecretName(name) && eq < part.length - 1) {
				n.masked++;
				return `${part.slice(0, eq)}=${REDACTED}`;
			}
			const raw = part.slice(eq + 1);
			return `${part.slice(0, eq)}=${encodeMasked(safeDecode(raw), raw, n)}`;
		})
		.join("&");
}

/** At most `max` bytes of UTF-8, cut on a character. */
export function cutBytes(text: string, max: number): { text: string; truncated: boolean } {
	// A UTF-16 unit is at most 3 bytes of UTF-8: text this short needs no encoding to know it fits.
	if (text.length * 3 <= max) return { text, truncated: false };
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= max) return { text, truncated: false };
	return {
		text: new TextDecoder().decode(bytes.subarray(0, max)).replace(/\uFFFD+$/, ""),
		truncated: true,
	};
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

/**
 * A body as it is kept: masked whole, then cut to `max` bytes. JSON that parses is written indented, masked by
 * key; newline-delimited JSON a line at a time. JSON that does not parse, a body over `MASK_MAX` characters, and
 * HTML or XML are refused: not kept, with the reason.
 */
export function maskBody(raw: string, kind: BodyKind, max: number): MaskedBody | RefusedBody {
	if (kind === "markup") return { refused: "HTML and XML bodies are not kept" };
	if (raw.length > MASK_MAX) return { refused: "too large to mask whole, not kept" };
	const n: MaskCount = { masked: 0 };
	function done(text: string): MaskedBody {
		const cut = cutBytes(text, max);
		return { text: cut.text, kind, truncated: cut.truncated, masked: n.masked };
	}
	if (kind === "form") return done(maskForm(raw, n));
	if (kind === "text") return done(maskText(raw, n));
	const parsed = parseJson(raw);
	if (parsed.ok) return done(JSON.stringify(maskJson(parsed.value, n), null, 2));
	const lines = raw.split("\n");
	if (lines.length > 1) {
		const each = lines.map(function parseLine(line) {
			return line.trim() ? parseJson(line) : null;
		});
		if (
			each.every(function parsedOk(p) {
				return p === null || p.ok;
			})
		)
			return done(
				each
					.map(function write(p, i) {
						return p?.ok ? JSON.stringify(maskJson(p.value, n)) : (lines[i] ?? "");
					})
					.join("\n"),
			);
	}
	return { refused: "JSON that does not parse is not kept" };
}

/** Whether a result of `maskBody` was refused. */
export function isRefused(body: MaskedBody | RefusedBody): body is RefusedBody {
	return "refused" in body;
}

// URLs ---------------------------------------------------------------------------------------------------------

/** A query or a fragment's `name=value` pairs, split on `?`, `&`, `;` and `#`. */
const URL_PARAM = /(^|[?&;#/])([^=&?;#/]{1,128})=([^&?;#]*)/g;
const URL_PARAMS: ReadonlySet<string> = new Set(SECRET_PARAMS);

/**
 * An address as it is kept: the value of a secret parameter in its query or its fragment (`?code=`,
 * `#access_token=`, `?X-Amz-Signature=`, `?reset_token=`) masked, a user and password before the host masked, and
 * JWTs and bearer tokens anywhere in it. The path is kept. `n` counts what was masked.
 */
export function maskUrl(url: string, n: MaskCount = { masked: 0 }): string {
	const hash = url.indexOf("#");
	const head = hash < 0 ? url : url.slice(0, hash);
	const fragment = hash < 0 ? null : url.slice(hash + 1);
	const query = head.indexOf("?");
	let base = query < 0 ? head : head.slice(0, query);
	base = base.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]+)@/i, function userinfo(_whole, scheme) {
		n.masked++;
		return `${scheme}${REDACTED}@`;
	});
	function params(part: string): string {
		return part.replace(
			URL_PARAM,
			function param(whole: string, sep: string, name: string, value: string) {
				const key = safeDecode(name).trim();
				if (!value) return whole;
				if (isSecretName(key) || URL_PARAMS.has(key.toLowerCase())) {
					n.masked++;
					return `${sep}${name}=${REDACTED}`;
				}
				// An address inside a parameter, percent-encoded: masked as one.
				const inner = safeDecode(value);
				if (inner !== value && /^[a-z][a-z0-9+.-]*:\/\/|[?#]/i.test(inner)) {
					const masked = maskUrl(inner, n);
					if (masked !== inner) return `${sep}${name}=${encodeURIComponent(masked)}`;
				}
				return whole;
			},
		);
	}
	const withQuery = query < 0 ? base : `${base}?${params(head.slice(query + 1))}`;
	const masked = fragment === null ? withQuery : `${withQuery}#${params(fragment)}`;
	return maskText(masked, n);
}

// Headers ------------------------------------------------------------------------------------------------------

/** Headers whose values are always credentials, whatever they hold. */
const SECRET_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"x-csrf-token",
	"x-xsrf-token",
]);

/** The most headers kept of one request or response. */
const HEADERS_MAX = 100;

/**
 * Headers as they are kept: names lower-cased, credential headers (`authorization`, `cookie`, `x-api-key`,
 * anything named like a token or secret) masked whole, other values masked as text and cut to `maxValue`.
 */
export function maskHeaders(
	headers: Record<string, unknown>,
	n: MaskCount = { masked: 0 },
	maxValue = 1000,
): Record<string, string> {
	const out: Record<string, string> = {};
	let count = 0;
	for (const [name, value] of Object.entries(headers)) {
		if (++count > HEADERS_MAX) break;
		const key = name.toLowerCase();
		if (SECRET_HEADERS.has(key) || isSecretName(key)) {
			n.masked++;
			out[key] = REDACTED;
			continue;
		}
		const text = maskText(String(value), n);
		out[key] = text.length <= maxValue ? text : `${text.slice(0, maxValue)}...`;
	}
	return out;
}

// Typed values -------------------------------------------------------------------------------------------------

/** The forms a page may write a typed value in: as typed, URL-encoded, form-encoded, JSON-escaped, HTML-escaped. */
export function valueForms(value: string): Array<string> {
	function lowerHex(text: string): string {
		return text.replace(/%[0-9A-F]{2}/g, function lower(h) {
			return h.toLowerCase();
		});
	}
	const url = encodeURIComponent(value);
	const form = new URLSearchParams({ v: value }).toString().slice(2);
	const json = JSON.stringify(value).slice(1, -1);
	const html = value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
	return [
		...new Set([
			value,
			url,
			lowerHex(url),
			form,
			lowerHex(form),
			json,
			json.replace(/\//g, "\\/"),
			json.replace(/[<>&']/g, function unicode(c) {
				return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
			}),
			JSON.stringify(json).slice(1, -1),
			html,
			html.replace(/'/g, "&#39;"),
			html.replace(/'/g, "&#x27;"),
		]),
	];
}

/**
 * A matcher of values that must never be kept (what a person typed into a password field), in every form a page
 * may write them. Shorter than 4 characters: not matched. Null: nothing to match.
 */
export function secretMatcher(values: Iterable<string>): RegExp | null {
	const forms = [
		...new Set(
			[...values].flatMap(function formsOf(v) {
				return v.length >= 4 ? valueForms(v) : [];
			}),
		),
	]
		.sort(function longestFirst(a, b) {
			return b.length - a.length;
		})
		.map(escapeRegExp);
	return forms.length > 0 ? new RegExp(forms.join("|"), "g") : null;
}

/** `text` with every match of `matcher` replaced by the mask. */
export function maskSecrets(text: string, matcher: RegExp | null): string {
	return matcher ? text.replace(matcher, REDACTED) : text;
}
