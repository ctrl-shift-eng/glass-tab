// How a GlassTab MCP tool is made and registered with the MCP SDK: a strict schema from a zod shape, a handler,
// and what kind of thing it does (its hints). A handler returns a plain object, answered as JSON text, or
// `WithImage` for a picture beside it; what it throws is the tool's error, in its own words, with the browser
// error's code in front when there is one.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BrowserError } from "../domain/browser.js";

/**
 * `read`: reads the daemon's own state. `untrusted`: reads what a site wrote (page text, console, network).
 * `write`: writes the daemon's own state and nothing else. `external`: acts on a page, which can reach the web.
 */
export type ToolMode = "read" | "untrusted" | "write" | "external";

/** A picture in a tool's result: base64 data and its type. */
export interface McpImage {
	data: string;
	mimeType: string;
}

/** A tool result with a picture beside its structured part. */
export class WithImage {
	constructor(
		readonly structured: Record<string, unknown>,
		readonly image: McpImage | null,
	) {}
}

export interface Tool {
	name: string;
	description: string;
	schema: z.ZodObject;
	mode: ToolMode;
	run(args: unknown): Promise<unknown>;
}

export type Maker = <S extends z.ZodRawShape>(
	name: string,
	description: string,
	shape: S,
	run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>,
	mode?: ToolMode,
) => Tool;

/** A tool: `run` gets its arguments checked against a strict object of `shape`. */
export function tool<S extends z.ZodRawShape>(
	name: string,
	description: string,
	shape: S,
	run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>,
	mode: ToolMode = "read",
): Tool {
	const schema = z.strictObject(shape);
	return {
		name,
		description,
		schema,
		mode,
		run(args) {
			return run(schema.parse(args) as z.output<z.ZodObject<S>>);
		},
	};
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** What a handler returned, as a tool result's content. */
export function contentOf(value: unknown): Array<Content> {
	if (value instanceof WithImage) {
		const out: Array<Content> = [{ type: "text", text: JSON.stringify(value.structured, null, 1) }];
		if (value.image)
			out.push({ type: "image", data: value.image.data, mimeType: value.image.mimeType });
		return out;
	}
	return [{ type: "text", text: JSON.stringify(value ?? null, null, 1) }];
}

/** An error as a tool answers it: `code: message` for a browser error, the message otherwise. */
export function toolError(error: unknown): string {
	if (error instanceof BrowserError) return `${error.code}: ${error.message}`;
	if (error instanceof z.ZodError)
		return `invalid: ${error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ")}`;
	return error instanceof Error ? error.message : String(error);
}

function annotations(mode: ToolMode): {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	openWorldHint: boolean;
} {
	return {
		readOnlyHint: mode === "read" || mode === "untrusted",
		destructiveHint: mode === "write",
		openWorldHint: mode === "untrusted" || mode === "external",
	};
}

/** Runs a tool and answers its MCP result: content, or the error as text with `isError`. */
export async function callTool(
	t: Tool,
	args: unknown,
): Promise<{ content: Array<Content>; isError?: true }> {
	try {
		return { content: contentOf(await t.run(args ?? {})) };
	} catch (error) {
		return { isError: true, content: [{ type: "text", text: toolError(error) }] };
	}
}

/** Registers each tool with the server. */
export function register(server: McpServer, tools: ReadonlyArray<Tool>): void {
	for (const t of tools)
		server.registerTool(
			t.name,
			{ description: t.description, inputSchema: t.schema, annotations: annotations(t.mode) },
			function handle(args: unknown) {
				return callTool(t, args);
			},
		);
}
