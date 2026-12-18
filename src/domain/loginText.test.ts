import assert from "node:assert/strict";
import { test } from "node:test";
import { loginForms, loginMatcher, REDACTED, redactLogin } from "./loginText.js";

const USERNAME = "Ada.Tester+qa@Example.com";
const PASSWORD = `pa ss!"w\\d&'(x)*~`;
const matcher = loginMatcher({ usernames: [USERNAME], passwords: [PASSWORD] });

test("a value is matched as it is, URL-encoded, form-encoded and JSON-escaped", () => {
	const forms = loginForms(PASSWORD);
	assert.ok(forms.includes(PASSWORD));
	assert.ok(forms.includes(encodeURIComponent(PASSWORD)));
	// URLSearchParams: a space as +, ! ' ( ) ~ as %21 %27 %28 %29 %7E.
	assert.ok(forms.includes("pa+ss%21%22w%5Cd%26%27%28x%29*%7E"));
	assert.ok(forms.includes(JSON.stringify(PASSWORD).slice(1, -1)));
	for (const form of forms) assert.equal(redactLogin(`[${form}]`, matcher), `[${REDACTED}]`);
	const posted = new URLSearchParams({ email: USERNAME, password: PASSWORD }).toString();
	assert.equal(redactLogin(posted, matcher), `email=${REDACTED}&password=${REDACTED}`);
	const json = JSON.stringify({ email: USERNAME, password: PASSWORD });
	assert.equal(redactLogin(json, matcher), JSON.stringify({ email: REDACTED, password: REDACTED }));
});

test("a username is matched in any case; a password only exactly", () => {
	assert.equal(
		redactLogin(`no account ${USERNAME.toLowerCase()}`, matcher),
		`no account ${REDACTED}`,
	);
	assert.equal(redactLogin(encodeURIComponent(USERNAME.toUpperCase()), matcher), REDACTED);
	assert.equal(redactLogin(PASSWORD.toUpperCase(), matcher), PASSWORD.toUpperCase());
});

test("short values and no values take nothing out", () => {
	const none = loginMatcher({ usernames: [], passwords: ["abc"] });
	assert.deepEqual(none, { exact: null, anyCase: null });
	assert.equal(redactLogin("abc", none), "abc");
});

test("lower-case hex, other JSON escapes, JSON escaped twice and HTML text are matched too", () => {
	const value = `a/b&c<d>'e"f\\g`;
	const m = loginMatcher({ usernames: [], passwords: [value] });
	const lower = (t: string) => t.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase());
	const forms = [
		lower(encodeURIComponent(value)),
		lower(new URLSearchParams({ v: value }).toString().slice(2)),
		JSON.stringify(value).slice(1, -1).replace(/\//g, "\\/"),
		JSON.stringify(value)
			.slice(1, -1)
			.replace(/[<>&']/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
		JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1),
		"a/b&amp;c&lt;d&gt;&#39;e&quot;f\\g",
		"a/b&amp;c&lt;d&gt;&#x27;e&quot;f\\g",
	];
	for (const form of forms) assert.equal(redactLogin(`[${form}]`, m), `[${REDACTED}]`);
	assert.ok(redactLogin(JSON.stringify(JSON.stringify({ p: value })), m).includes(REDACTED));
});
