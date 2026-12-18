import assert from "node:assert/strict";
import { test } from "node:test";
import { type AXNode, outline } from "./browserSnapshot.js";
import { matchObject } from "./match.test.js";

const v = (value: unknown) => ({ type: "string", value });
let n = 0;
const ref = (b: number) => `r.1.${b}`;
/** Refs vary with the order nodes were made; the outline's shape is what is checked. */
const bare = (text: string) => text.replace(/ref=r\.1\.\d+/g, "ref");
function node(
	role: string,
	name: string,
	children: Array<AXNode> = [],
	extra: Partial<AXNode> = {},
): Array<AXNode> {
	const id = String(++n);
	const kids = children.filter((c) => c.parentId === undefined);
	for (const k of kids) k.parentId = id;
	return [
		{
			nodeId: id,
			role: v(role),
			name: v(name),
			childIds: kids.map((k) => k.nodeId),
			backendDOMNodeId: 100 + n,
			...extra,
		},
		...children,
	];
}

test("an outline keeps named elements, drops nameless wrappers and repeated text, and gives refs", () => {
	n = 0;
	const tree = node("RootWebArea", "Sign in", [
		...node("generic", "", [
			...node("heading", "Welcome", node("StaticText", "Welcome"), {
				properties: [{ name: "level", value: { type: "integer", value: 1 } }],
			}),
			...node("textbox", "Email", [], {
				value: v("a@b.c"),
				properties: [{ name: "focused", value: { type: "boolean", value: true } }],
			}),
			...node("textbox", "Password", [], { value: v("hunter2") }),
			...node("button", "Next", [], {
				properties: [{ name: "disabled", value: { type: "boolean", value: false } }],
			}),
			...node("StaticText", "Need help?"),
		]),
	]);
	const password = tree.find((x) => x.name?.value === "Password")?.backendDOMNodeId;
	const out = outline([{ nodes: tree, ref, secret: (b) => b === password }], 10_000);
	assert.equal(
		bare(out.text),
		[
			`- heading "Welcome" [level=1] [ref]`,
			`- textbox "Email" [focused] value="a@b.c" [ref]`,
			`- textbox "Password" value=[redacted] [ref]`,
			`- button "Next" [ref]`,
			`- text "Need help?"`,
		].join("\n"),
	);
	matchObject(out, { truncated: false, omitted: 0, uninspected: [] });
});

test("an outline is cut at maxLength and says how much it left out", () => {
	n = 0;
	const items = Array.from({ length: 50 }, (_, i) => node("link", `Item ${i}`)).flat();
	const out = outline([{ nodes: node("RootWebArea", "", items), ref }], 200);
	assert.ok(out.text.length <= 200);
	assert.equal(out.truncated, true);
	assert.ok(out.omitted > 40);
});

test("frames are nested under their url, and one that could not be read is listed", () => {
	n = 0;
	const main = node("RootWebArea", "", node("button", "Top"));
	const child = node(
		"RootWebArea",
		"",
		node("checkbox", "Agree", [], {
			properties: [{ name: "checked", value: { type: "tristate", value: "true" } }],
		}),
	);
	const out = outline(
		[
			{ nodes: main, ref },
			{ url: "https://pay.example/", nodes: child, ref },
			{ url: "https://ads.example/", nodes: null, error: "target closed", ref },
		],
		10_000,
	);
	assert.equal(
		bare(out.text),
		[
			`- button "Top" [ref]`,
			`- frame "https://pay.example/":`,
			`  - checkbox "Agree" [checked] [ref]`,
			`- frame "https://ads.example/":`,
			"  - (not inspected)",
		].join("\n"),
	);
	assert.deepEqual(out.uninspected, ["frame https://ads.example/: target closed"]);
});

test("a canvas is reported as something the outline cannot describe", () => {
	n = 0;
	const out = outline([{ nodes: node("RootWebArea", "", node("Canvas", "")), ref }], 10_000);
	assert.deepEqual(out.uninspected, [
		"1 canvas element: drawn, not described; use a screenshot and x/y",
	]);
});
