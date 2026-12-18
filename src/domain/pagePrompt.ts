// What an agent passes to a page plugin's action, and what a plugin declares it takes: an action's input checked
// against its schema (defaults filled, unknown fields refused), a schema checked when a plugin loads, and a short
// description of the input for tool listings. Also the generic prompt box selectors a plugin may use to find a
// page's own text box and send button. Pure.

import type { InputField, InputSchema } from "../plugin.js";
import { isStoreItemId } from "./captureItems.js";

type Obj = Record<string, unknown>;

/** A string input's length, at most, when its field names none. */
export const STRING_MAX = 10_000;
/** The most images an `images` field takes when it names no `max`. */
export const IMAGES_MAX = 16;
/** The most fields an action's input declares. */
export const FIELDS_MAX = 32;
/** A field's name: a JSON key an agent can type. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const EMPTY_SCHEMA: InputSchema = { fields: {} };

function isObject(value: unknown): value is Obj {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isImageRef(value: unknown): boolean {
	if (!isObject(value)) return false;
	const keys = Object.keys(value);
	return keys.length === 1 && keys[0] === "imageId" && isStoreItemId(value.imageId);
}

export type CheckedInput = { ok: true; value: Obj } | { ok: false; error: string };

/** `input` checked against `schema`, with defaults filled in, or why not. Unknown fields are refused. */
export function checkInput(schema: InputSchema, input: unknown): CheckedInput {
	const given = input === undefined || input === null ? {} : input;
	if (!isObject(given)) return { ok: false, error: "input must be an object" };
	for (const key of Object.keys(given))
		if (!Object.hasOwn(schema.fields, key))
			return { ok: false, error: `${key}: not an input of this action` };
	const value: Obj = {};
	for (const [key, field] of Object.entries(schema.fields)) {
		const x = given[key];
		if (x === undefined || x === null) {
			if ("default" in field && field.default !== undefined) value[key] = field.default;
			else if (schema.required?.includes(key)) return { ok: false, error: `${key}: required` };
			continue;
		}
		const problem = fieldProblem(field, x);
		if (problem) return { ok: false, error: `${key}: ${problem}` };
		value[key] = x;
	}
	return { ok: true, value };
}

function fieldProblem(field: InputField, x: unknown): string | null {
	switch (field.type) {
		case "string": {
			if (typeof x !== "string") return "must be text";
			const max = field.maxLength ?? STRING_MAX;
			if (x.length > max) return `at most ${max} characters`;
			if (field.enum && !field.enum.includes(x)) return `one of ${field.enum.join(", ")}`;
			return null;
		}
		case "number":
			if (typeof x !== "number" || !Number.isFinite(x)) return "must be a number";
			if (field.minimum !== undefined && x < field.minimum) return `at least ${field.minimum}`;
			if (field.maximum !== undefined && x > field.maximum) return `at most ${field.maximum}`;
			return null;
		case "boolean":
			return typeof x === "boolean" ? null : "must be true or false";
		case "images": {
			if (!Array.isArray(x) || x.length === 0 || !x.every(isImageRef))
				return "a list of { imageId } naming image items";
			const max = field.max ?? IMAGES_MAX;
			return x.length > max ? `at most ${max}` : null;
		}
	}
}

/** What is wrong with a schema a plugin declares, or an empty list. Each problem names its field. */
export function schemaProblems(schema: unknown): Array<string> {
	if (!isObject(schema)) return ["input must be an object with fields"];
	const fields = schema.fields;
	if (!isObject(fields)) return ["input.fields must be an object"];
	const problems: Array<string> = [];
	const names = Object.keys(fields);
	if (names.length > FIELDS_MAX) problems.push(`input declares more than ${FIELDS_MAX} fields`);
	for (const name of names) {
		if (!FIELD_NAME.test(name))
			problems.push(`input field ${JSON.stringify(name)}: not a field name`);
		problems.push(
			...declaredFieldProblems(fields[name]).map(function named(problem) {
				return `input field ${name}: ${problem}`;
			}),
		);
	}
	const required = schema.required;
	if (required !== undefined) {
		if (!Array.isArray(required)) problems.push("input.required must be a list of field names");
		else
			for (const name of required)
				if (typeof name !== "string" || !Object.hasOwn(fields, name))
					problems.push(`input requires ${String(name)}, which it does not declare`);
	}
	return problems;
}

function declaredFieldProblems(field: unknown): Array<string> {
	if (!isObject(field)) return ["must be an object"];
	const problems: Array<string> = [];
	if (typeof field.title !== "string" || field.title.length === 0) problems.push("needs a title");
	if (field.description !== undefined && typeof field.description !== "string")
		problems.push("description must be text");
	switch (field.type) {
		case "string":
			if (field.enum !== undefined) {
				if (
					!Array.isArray(field.enum) ||
					field.enum.length === 0 ||
					!field.enum.every(function text(x) {
						return typeof x === "string";
					})
				)
					problems.push("enum must be a list of text");
			}
			if (
				field.maxLength !== undefined &&
				!(Number.isInteger(field.maxLength) && Number(field.maxLength) > 0)
			)
				problems.push("maxLength must be a whole number above 0");
			if (field.default !== undefined && typeof field.default !== "string")
				problems.push("default must be text");
			break;
		case "number":
			for (const key of ["minimum", "maximum", "default"])
				if (field[key] !== undefined && !Number.isFinite(field[key]))
					problems.push(`${key} must be a number`);
			break;
		case "boolean":
			if (field.default !== undefined && typeof field.default !== "boolean")
				problems.push("default must be true or false");
			break;
		case "images":
			if (field.max !== undefined && !(Number.isInteger(field.max) && Number(field.max) > 0))
				problems.push("max must be a whole number above 0");
			break;
		default:
			problems.push("type must be string, number, boolean or images");
	}
	return problems;
}

/** One line per field, for a tool's listing: `name (string, required): title. description`. */
export function describeInput(schema: InputSchema): Array<string> {
	return Object.entries(schema.fields).map(function line([name, field]) {
		const required = schema.required?.includes(name) ? ", required" : "";
		const extra =
			field.type === "string" && field.enum
				? ` One of: ${field.enum.join(", ")}.`
				: field.type === "number" && (field.minimum !== undefined || field.maximum !== undefined)
					? ` Range: ${field.minimum ?? "any"} to ${field.maximum ?? "any"}.`
					: "";
		const description = field.description ? ` ${field.description}` : "";
		return `${name} (${field.type}${required}): ${field.title}.${description}${extra}`;
	});
}

// Prompt boxes -------------------------------------------------------------------------------------------------

/**
 * CSS selectors for a page's prompt box and its send button, most specific first. `boxNearSend`: boxes taken only
 * with a send button near them (in their form or fieldset), so a search field is not one.
 */
export interface PromptSelectors {
	box: ReadonlyArray<string>;
	boxNearSend: ReadonlyArray<string>;
	send: ReadonlyArray<string>;
}

/** Any site's: a text box, else an editable element with a send button near it. */
export const GENERIC_PROMPT: PromptSelectors = {
	box: ['[role="textbox"][contenteditable="true"]', '[role="textbox"]'],
	boxNearSend: ['[contenteditable="true"]', "textarea"],
	send: ['button[type="submit"]', 'button[aria-label^="Send" i]', 'button[data-testid*="send" i]'],
};

/** A plugin's own selectors first, then the generic ones. */
export function promptSelectors(own: Partial<PromptSelectors> = {}): PromptSelectors {
	return {
		box: [...(own.box ?? []), ...GENERIC_PROMPT.box],
		boxNearSend: [...(own.boxNearSend ?? []), ...GENERIC_PROMPT.boxNearSend],
		send: [...(own.send ?? []), ...GENERIC_PROMPT.send],
	};
}

export const PROMPT_LIMITS = {
	/** One prompt's text, in characters. */
	text: 100_000,
} as const;

/** What is wrong with a prompt's text, or null. */
export function promptProblem(text: unknown): string | null {
	if (typeof text !== "string") return "text must be a string";
	if (text.trim().length === 0) return "text is empty";
	if (text.length > PROMPT_LIMITS.text) return `text is over ${PROMPT_LIMITS.text} characters`;
	return null;
}
