import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InputSchema } from "../plugin.js";
import {
	checkInput,
	describeInput,
	GENERIC_PROMPT,
	promptProblem,
	promptSelectors,
	STRING_MAX,
	schemaProblems,
} from "./pagePrompt.js";

const SCHEMA: InputSchema = {
	fields: {
		query: { type: "string", title: "Query", maxLength: 10 },
		mode: { type: "string", title: "Mode", enum: ["fast", "full"], default: "fast" },
		count: { type: "number", title: "Count", minimum: 1, maximum: 5 },
		deep: { type: "boolean", title: "Deep" },
		images: { type: "images", title: "Images", max: 2 },
	},
	required: ["query"],
};

describe("action input", () => {
	it("fills defaults and keeps what was given", () => {
		const checked = checkInput(SCHEMA, { query: "cats", count: 3 });
		assert.deepEqual(checked, { ok: true, value: { query: "cats", mode: "fast", count: 3 } });
	});

	it("takes no input as an empty object", () => {
		assert.deepEqual(checkInput({ fields: {} }, undefined), { ok: true, value: {} });
		assert.deepEqual(checkInput({ fields: {} }, null), { ok: true, value: {} });
	});

	it("refuses what the schema does not allow, naming the field", () => {
		const cases: Array<[unknown, RegExp]> = [
			[[], /input must be an object/],
			[{}, /query: required/],
			[{ query: "x", extra: 1 }, /extra: not an input/],
			[{ query: 5 }, /query: must be text/],
			[{ query: "x".repeat(11) }, /at most 10 characters/],
			[{ query: "x", mode: "slow" }, /mode: one of fast, full/],
			[{ query: "x", count: 0 }, /count: at least 1/],
			[{ query: "x", count: 9 }, /count: at most 5/],
			[{ query: "x", count: Number.NaN }, /count: must be a number/],
			[{ query: "x", deep: "yes" }, /deep: must be true or false/],
			[{ query: "x", images: [{ path: "/tmp/a.png" }] }, /images: a list of \{ imageId \}/],
			[
				{
					query: "x",
					images: [{ imageId: "local/a/b" }, { imageId: "local/a/c" }, { imageId: "local/a/d" }],
				},
				/images: at most 2/,
			],
		];
		for (const [input, error] of cases) {
			const checked = checkInput(SCHEMA, input);
			assert.equal(checked.ok, false, JSON.stringify(input));
			if (!checked.ok) assert.match(checked.error, error);
		}
	});

	it("bounds a string with no maxLength", () => {
		const schema: InputSchema = { fields: { text: { type: "string", title: "Text" } } };
		assert.equal(checkInput(schema, { text: "x".repeat(STRING_MAX) }).ok, true);
		assert.equal(checkInput(schema, { text: "x".repeat(STRING_MAX + 1) }).ok, false);
	});

	it("takes image items by id", () => {
		const checked = checkInput(SCHEMA, { query: "x", images: [{ imageId: "local/a/b" }] });
		assert.equal(checked.ok, true);
	});
});

describe("declared schemas", () => {
	it("passes a sound schema", () => {
		assert.deepEqual(schemaProblems(SCHEMA), []);
	});

	it("names each problem with its field", () => {
		const problems = schemaProblems({
			fields: {
				"bad name": { type: "string", title: "X" },
				noTitle: { type: "string" },
				what: { type: "date", title: "When" },
				enumBad: { type: "string", title: "E", enum: [] },
				numBad: { type: "number", title: "N", minimum: "1" },
				imgBad: { type: "images", title: "I", max: 0 },
			},
			required: ["missing"],
		});
		const text = problems.join("\n");
		assert.match(text, /"bad name": not a field name/);
		assert.match(text, /noTitle: needs a title/);
		assert.match(text, /what: type must be/);
		assert.match(text, /enumBad: enum must be a list of text/);
		assert.match(text, /numBad: minimum must be a number/);
		assert.match(text, /imgBad: max must be a whole number/);
		assert.match(text, /requires missing, which it does not declare/);
		assert.deepEqual(schemaProblems(null), ["input must be an object with fields"]);
		assert.deepEqual(schemaProblems({ fields: [] }), ["input.fields must be an object"]);
	});

	it("describes each field in one line", () => {
		const lines = describeInput(SCHEMA);
		assert.equal(lines[0], "query (string, required): Query.");
		assert.equal(lines[1], "mode (string): Mode. One of: fast, full.");
		assert.equal(lines[2], "count (number): Count. Range: 1 to 5.");
	});
});

describe("prompt boxes", () => {
	it("tries a plugin's own selectors before the generic ones", () => {
		const selectors = promptSelectors({ box: ["#composer"], send: ["#go"] });
		assert.equal(selectors.box[0], "#composer");
		assert.deepEqual(selectors.box.slice(1), [...GENERIC_PROMPT.box]);
		assert.equal(selectors.send[0], "#go");
		assert.deepEqual(selectors.boxNearSend, [...GENERIC_PROMPT.boxNearSend]);
		assert.deepEqual(promptSelectors(), GENERIC_PROMPT);
	});

	it("checks a prompt's text", () => {
		assert.equal(promptProblem("hello"), null);
		assert.equal(promptProblem("   "), "text is empty");
		assert.equal(promptProblem(3), "text must be a string");
		assert.match(promptProblem("x".repeat(100_001)) ?? "", /over 100000/);
	});
});
