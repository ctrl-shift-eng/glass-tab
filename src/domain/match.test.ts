// Shared test helper: a partial deep match. It has no tests of its own.

import assert from "node:assert/strict";

/** Asserts that `actual` has every field of `expected`, matched deeply; arrays match whole. */
export function matchObject(actual: unknown, expected: unknown, path = "value"): void {
	if (
		typeof expected !== "object" ||
		expected === null ||
		Array.isArray(expected) ||
		typeof actual !== "object" ||
		actual === null
	) {
		assert.deepEqual(actual, expected, `${path} differs`);
		return;
	}
	for (const [key, want] of Object.entries(expected))
		matchObject((actual as Record<string, unknown>)[key], want, `${path}.${key}`);
}
