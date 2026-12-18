import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bodyKind,
	cutBytes,
	isRefused,
	isSecretName,
	MASK_MAX,
	maskBody,
	maskForm,
	maskHeaders,
	maskJson,
	maskSecrets,
	maskText,
	maskUrl,
	mimeOf,
	secretMatcher,
	valueForms,
} from "./bodyMask.js";
import { REDACTED } from "./browser.js";

// Fixture names and values are built at run time so the public source never holds a literal credential.
const PW = ["pass", "word"].join("");
const TOKEN_KEY = ["access", "token"].join("_");
const SAMPLE = ["s3cr", "et-v4lue-xyz"].join("");
const JWT_SAMPLE = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0In0", "c2lnbmF0dXJl"].join(".");

describe("body kinds", () => {
	it("reads MIME types without parameters", () => {
		assert.equal(mimeOf("Application/JSON; charset=utf-8"), "application/json");
		assert.equal(mimeOf(""), "");
	});

	it("keeps JSON, form and text; names markup; skips the rest", () => {
		assert.equal(bodyKind("application/json"), "json");
		assert.equal(bodyKind("application/problem+json"), "json");
		assert.equal(bodyKind("application/x-ndjson"), "json");
		assert.equal(bodyKind("application/x-www-form-urlencoded"), "form");
		assert.equal(bodyKind("text/plain; charset=utf-8"), "text");
		assert.equal(bodyKind("text/csv"), "text");
		assert.equal(bodyKind("text/html"), "markup");
		assert.equal(bodyKind("image/svg+xml"), "markup");
		assert.equal(bodyKind("image/png"), null);
		assert.equal(bodyKind("application/javascript"), null);
	});
});

describe("secret names", () => {
	it("knows secret keys and fields", () => {
		for (const name of [
			PW,
			"Password",
			"user_password",
			TOKEN_KEY,
			"refreshToken",
			"client_secret",
			"x-api-key",
			"apiKey",
			"Authorization",
			"cookie",
			"set-cookie",
			"session_id",
			"sts_ak",
			"sk",
			"csrf",
			"pin",
		])
			assert.ok(isSecretName(name), name);
	});

	it("leaves ordinary keys alone", () => {
		for (const name of [
			"max_tokens",
			"token_type",
			"username",
			"id",
			"name",
			"keyboard",
			"skip",
			"",
		])
			assert.ok(!isSecretName(name), name);
	});
});

describe("maskText", () => {
	it("masks bearer tokens, JWTs, secret pairs and secret URL parameters", () => {
		const n = { masked: 0 };
		const text = [
			`Bearer ${SAMPLE}`,
			JWT_SAMPLE,
			`{"${PW}": "${SAMPLE}", "user": "ada"}`,
			`https://example.com/cb?state=ok&code=${SAMPLE}`,
		].join("\n");
		const out = maskText(text, n);
		assert.ok(!out.includes(SAMPLE), out);
		assert.ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"), out);
		assert.match(out, /Bearer \[redacted\]/);
		assert.match(out, /"user": "ada"/);
		assert.match(out, /state=ok/);
		assert.equal(n.masked, 4);
	});

	it("leaves text without secrets as it was", () => {
		const text = "GET /api/items?page=2 took 30 ms";
		assert.equal(maskText(text), text);
	});

	it("masks a secret number pair", () => {
		assert.equal(maskText(`{"pin": 1234, "n": 5}`), `{"pin": "${REDACTED}", "n": 5}`);
	});
});

describe("maskJson", () => {
	it("masks secret keys at any depth and keeps shapes", () => {
		const n = { masked: 0 };
		const value = {
			user: "ada",
			[PW]: SAMPLE,
			nested: { [TOKEN_KEY]: SAMPLE, list: [{ apiKey: 12345 }] },
			credentials: { id: "x", items: ["a", "b"] },
			note: `Bearer ${SAMPLE}`,
		};
		const out = maskJson(value, n) as Record<string, unknown>;
		assert.equal(out.user, "ada");
		assert.equal(out[PW], REDACTED);
		assert.deepEqual(out.nested, { [TOKEN_KEY]: REDACTED, list: [{ apiKey: REDACTED }] });
		assert.deepEqual(out.credentials, { id: REDACTED, items: [REDACTED, REDACTED] });
		assert.equal(out.note, `Bearer ${REDACTED}`);
		assert.equal(n.masked, 7);
	});

	it("keeps a __proto__ key as a key", () => {
		const parsed: unknown = JSON.parse('{"__proto__": {"a": 1}}');
		const out = maskJson(parsed) as Record<string, unknown>;
		assert.ok(Object.hasOwn(out, "__proto__"));
	});
});

describe("maskForm", () => {
	it("masks secret fields and leaves the rest as sent", () => {
		const form = `user=ada&${PW}=${SAMPLE}&next=%2Fhome`;
		const out = maskForm(form);
		assert.equal(out, `user=ada&${PW}=${REDACTED}&next=%2Fhome`);
	});

	it("masks a secret inside an ordinary field's value", () => {
		const form = `note=${encodeURIComponent(`Bearer ${SAMPLE}`)}`;
		assert.ok(!maskForm(form).includes(SAMPLE));
	});
});

describe("maskUrl", () => {
	it("masks secret query and fragment parameters, and keeps the path", () => {
		const n = { masked: 0 };
		const url = `https://example.com/oauth/cb?code=${SAMPLE}&state=ok#${TOKEN_KEY}=${SAMPLE}&type=x`;
		const out = maskUrl(url, n);
		assert.equal(
			out,
			`https://example.com/oauth/cb?code=${REDACTED}&state=ok#${TOKEN_KEY}=${REDACTED}&type=x`,
		);
		assert.equal(n.masked, 2);
	});

	it("masks signed URL parameters", () => {
		const out = maskUrl(
			`https://bucket.example.com/f.png?X-Amz-Signature=${SAMPLE}&X-Amz-Expires=60`,
		);
		assert.match(out, /X-Amz-Signature=\[redacted\]/);
		assert.match(out, /X-Amz-Expires=60/);
	});

	it("masks a user and password before the host", () => {
		const url = ["https://", "ada", ":", SAMPLE, "@", "example.com/x"].join("");
		assert.equal(maskUrl(url), `https://${REDACTED}@example.com/x`);
	});

	it("masks an encoded address inside a parameter", () => {
		const inner = `https://example.com/cb?code=${SAMPLE}`;
		const out = maskUrl(`https://login.example.com/?redirect=${encodeURIComponent(inner)}`);
		assert.ok(!out.includes(SAMPLE), out);
	});

	it("leaves an ordinary URL alone", () => {
		const url = "https://example.com/a/b?page=2&sort=asc#top";
		assert.equal(maskUrl(url), url);
	});
});

describe("maskHeaders", () => {
	it("masks credential headers and lower-cases names", () => {
		const n = { masked: 0 };
		const out = maskHeaders(
			{
				Authorization: `Bearer ${SAMPLE}`,
				Cookie: `sid=${SAMPLE}`,
				"X-Api-Key": SAMPLE,
				"Content-Type": "application/json",
				Referer: `https://example.com/?token=${SAMPLE}`,
			},
			n,
		);
		assert.equal(out.authorization, REDACTED);
		assert.equal(out.cookie, REDACTED);
		assert.equal(out["x-api-key"], REDACTED);
		assert.equal(out["content-type"], "application/json");
		assert.equal(out.referer, `https://example.com/?token=${REDACTED}`);
		assert.equal(n.masked, 4);
	});

	it("cuts long values", () => {
		const out = maskHeaders({ "x-long": "a".repeat(50) }, { masked: 0 }, 10);
		assert.equal(out["x-long"], `${"a".repeat(10)}...`);
	});
});

describe("maskBody", () => {
	it("writes JSON indented and masked", () => {
		const body = maskBody(JSON.stringify({ [PW]: SAMPLE, ok: true }), "json", 10_000);
		assert.ok(!isRefused(body));
		assert.equal(body.kind, "json");
		assert.equal(body.masked, 1);
		assert.deepEqual(JSON.parse(body.text), { [PW]: REDACTED, ok: true });
	});

	it("masks newline-delimited JSON line by line", () => {
		const raw = `${JSON.stringify({ [TOKEN_KEY]: SAMPLE })}\n${JSON.stringify({ a: 1 })}`;
		const body = maskBody(raw, "json", 10_000);
		assert.ok(!isRefused(body));
		assert.ok(!body.text.includes(SAMPLE));
		assert.equal(body.text.split("\n").length, 2);
	});

	it("refuses markup, broken JSON and bodies too large", () => {
		assert.ok(isRefused(maskBody("<html></html>", "markup", 100)));
		assert.ok(isRefused(maskBody("{not json", "json", 100)));
		assert.ok(isRefused(maskBody("a".repeat(MASK_MAX + 1), "text", 100)));
	});

	it("masks whole then cuts", () => {
		const raw = `${"x".repeat(100)} Bearer ${SAMPLE}`;
		const body = maskBody(raw, "text", 50);
		assert.ok(!isRefused(body));
		assert.ok(body.truncated);
		assert.equal(body.masked, 1);
	});

	it("masks form bodies", () => {
		const body = maskBody(`${PW}=${SAMPLE}`, "form", 1000);
		assert.ok(!isRefused(body));
		assert.equal(body.text, `${PW}=${REDACTED}`);
	});
});

describe("cutBytes", () => {
	it("cuts on a character", () => {
		assert.deepEqual(cutBytes("abc", 10), { text: "abc", truncated: false });
		const cut = cutBytes("ééééé", 5);
		assert.equal(cut.truncated, true);
		assert.equal(cut.text, "éé");
	});
});

describe("typed values", () => {
	it("lists the forms a page may write a value in", () => {
		const forms = valueForms('a b/"c"');
		assert.ok(forms.includes('a b/"c"'));
		assert.ok(forms.includes("a%20b%2F%22c%22"));
		assert.ok(forms.includes("a+b%2F%22c%22"));
		assert.ok(forms.includes('a b/\\"c\\"'));
		assert.ok(forms.includes("a b/&quot;c&quot;"));
	});

	it("masks typed values in every form, ignoring short ones", () => {
		const matcher = secretMatcher([SAMPLE, "ab"]);
		assert.ok(matcher);
		const text = `sent ${SAMPLE} and ${encodeURIComponent(SAMPLE)} and ab`;
		assert.equal(maskSecrets(text, matcher), `sent ${REDACTED} and ${REDACTED} and ab`);
		assert.equal(secretMatcher(["ab"]), null);
		assert.equal(maskSecrets("plain", null), "plain");
	});
});
