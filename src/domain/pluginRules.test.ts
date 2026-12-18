import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { definePlugin, PLUGIN_API_VERSION } from "../plugin.js";
import {
	checkPlugin,
	globToRegExp,
	manifestOf,
	matchesPattern,
	matchesUrl,
} from "./pluginRules.js";

function run() {
	return Promise.resolve({});
}

const SOUND = {
	id: "hello",
	name: "Hello",
	actions: { go: { title: "Go", description: "Goes.", run } },
};

describe("matching pages", () => {
	it("matches any http or https page when a plugin names none", () => {
		assert.ok(matchesUrl({}, "https://example.com/"));
		assert.ok(matchesUrl({ matches: [] }, "http://127.0.0.1:8080/"));
		assert.ok(!matchesUrl({}, "about:blank"));
		assert.ok(!matchesUrl({}, "file:///etc/hosts"));
		assert.ok(!matchesUrl({}, undefined));
		assert.ok(!matchesUrl({}, "not a url"));
	});

	it("matches hosts, subdomains, paths and schemes", () => {
		const plugin = {
			matches: [
				{ hosts: ["example.com", "*.example.org"], path: "/app/*" },
				{ hosts: ["localhost"], schemes: ["http" as const] },
			],
		};
		assert.ok(matchesUrl(plugin, "https://example.com/app/one"));
		assert.ok(!matchesUrl(plugin, "https://example.com/app/one/two"));
		assert.ok(!matchesUrl(plugin, "http://example.com/app/one"));
		assert.ok(matchesUrl(plugin, "https://www.example.org/app/x"));
		assert.ok(!matchesUrl(plugin, "https://example.org/app/x"));
		assert.ok(!matchesUrl(plugin, "https://evil-example.org/app/x"));
		assert.ok(matchesUrl(plugin, "http://localhost:3000/anything"));
		assert.ok(!matchesUrl(plugin, "https://localhost/"));
		assert.ok(matchesPattern({ hosts: ["EXAMPLE.com"] }, new URL("https://example.COM/")));
	});

	it("turns a glob into a whole-string pattern", () => {
		assert.ok(globToRegExp("/a/*.json").test("/a/b.json"));
		assert.ok(!globToRegExp("/a/*.json").test("/a/b/c.json"));
		assert.ok(!globToRegExp("/a.b").test("/aXb"));
	});
});

describe("checking a plugin's shape", () => {
	it("passes a sound plugin and describes it without its handlers", () => {
		const checked = checkPlugin(SOUND);
		assert.equal(checked.ok, true);
		const manifest = manifestOf(SOUND, "/plugins/hello.mjs");
		assert.deepEqual(manifest, {
			id: "hello",
			name: "Hello",
			matches: [],
			pageCap: 1,
			actions: {
				go: { title: "Go", description: "Goes.", input: { fields: {} }, keepTabOpen: false },
			},
			source: "/plugins/hello.mjs",
		});
	});

	it("names every problem", () => {
		const checked = checkPlugin({
			id: "Bad Id",
			name: "",
			version: 2,
			matches: [{ hosts: [] }, { hosts: ["a.test"], path: "no-slash", schemes: ["ftp"] }],
			home: "ftp://x",
			pageCap: 9,
			actions: {
				"Bad-Name": { title: "X", description: "", run },
				no_run: { title: "No run", description: "" },
				bad_input: {
					title: "In",
					description: "",
					run,
					input: { fields: { x: { type: "date" } } },
				},
				bad_keep: { title: "K", description: "", run, keepTabOpen: "yes" },
			},
		});
		assert.equal(checked.ok, false);
		const text = checked.ok ? "" : checked.problems.join("\n");
		for (const expected of [
			/^id: lowercase/m,
			/^name: required/m,
			/^version: must be text/m,
			/matches\[0\]\.hosts/,
			/matches\[1\]\.path/,
			/matches\[1\]\.schemes/,
			/^home: an http or https address/m,
			/^pageCap: a whole number from 1 to 8/m,
			/actions\.Bad-Name: an action name/,
			/actions\.no_run\.run: must be a function/,
			/actions\.bad_input: input field x: needs a title/,
			/actions\.bad_keep\.keepTabOpen/,
		])
			assert.match(text, expected);
	});

	it("refuses GlassTab's own ids, no actions, and things that are not plugins", () => {
		const local = checkPlugin({ ...SOUND, id: "local" });
		assert.equal(local.ok, false);
		assert.match(local.ok ? "" : local.problems.join(), /GlassTab's own/);
		const none = checkPlugin({ ...SOUND, actions: {} });
		assert.match(none.ok ? "" : none.problems.join(), /at least one action/);
		for (const value of [undefined, null, 3, "plugin", [SOUND]]) {
			const checked = checkPlugin(value);
			assert.equal(checked.ok, false);
		}
	});
});

describe("the published contract", () => {
	it("returns a plugin as it is from definePlugin", () => {
		const plugin = definePlugin(SOUND);
		assert.equal(plugin, SOUND);
		assert.equal(PLUGIN_API_VERSION, 1);
	});
});
