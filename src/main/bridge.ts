// `glasstab mcp`: the stdio MCP server an agent such as Claude Code starts. It is a bridge: each JSON-RPC message
// read on stdin (the SDK's `StdioServerTransport`) is posted to the daemon's loopback /mcp with the token from
// `<home>/token`, and each answer is written back on stdout. Nothing else is ever written to stdout; the bridge's
// own lines go to stderr.
//
// The daemon is started detached when none is running (daemonClient.ts `ensureDaemon`, under the startup lock),
// so any number of agent sessions share one daemon and one Chrome with no token to copy. When the daemon goes away
// (`glasstab restart`), the next message finds or starts the new one and is sent again once.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
	DaemonError,
	type Endpoint,
	type EnsureOptions,
	endpointOf,
	ensureDaemon,
	parseRpcBody,
} from "./daemonClient.js";
import type { DaemonOptions } from "./options.js";

/** Where a message goes: a function, so a test can stand in for the daemon. */
export type Poster = (
	endpoint: Endpoint,
	message: JSONRPCMessage,
	protocol: string | null,
) => Promise<{ status: number; messages: Array<JSONRPCMessage> }>;

export interface BridgeOptions {
	daemon: DaemonOptions;
	/** The MCP transport to the agent. Default: stdin and stdout. */
	transport?: {
		start(): Promise<void>;
		send(message: JSONRPCMessage): Promise<void>;
		close(): Promise<void>;
		onmessage?: (message: JSONRPCMessage) => void;
		onclose?: () => void;
		onerror?: (error: Error) => void;
	};
	/** Finds or starts the daemon. Default: `ensureDaemon`. */
	ensure?: (options: DaemonOptions) => Promise<Endpoint>;
	post?: Poster;
	log?: (line: string) => void;
	ensureOptions?: EnsureOptions;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Posts one message to the daemon's /mcp and answers the messages it sent back. */
export async function postMessage(
	endpoint: Endpoint,
	message: JSONRPCMessage,
	protocol: string | null,
): Promise<{ status: number; messages: Array<JSONRPCMessage> }> {
	const response = await fetch(endpoint.url, {
		method: "POST",
		headers: {
			authorization: `Bearer ${endpoint.token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(protocol ? { "mcp-protocol-version": protocol } : {}),
		},
		body: JSON.stringify(message),
	});
	const body = await response.text();
	if (!body.trim()) return { status: response.status, messages: [] };
	let parsed: unknown;
	try {
		parsed = parseRpcBody(response.headers.get("content-type") ?? "", body);
	} catch {
		throw new DaemonError(`the daemon answered HTTP ${response.status} with no JSON-RPC message`);
	}
	const list = Array.isArray(parsed) ? parsed : [parsed];
	return { status: response.status, messages: list as Array<JSONRPCMessage> };
}

function idOf(message: JSONRPCMessage): string | number | null {
	return "id" in message && "method" in message ? (message.id as string | number) : null;
}

/** Runs the bridge until the agent closes stdin. Resolves then. */
export async function runBridge(options: BridgeOptions): Promise<void> {
	const log =
		options.log ??
		function stderr(line: string): void {
			process.stderr.write(`${line}\n`);
		};
	const transport = options.transport ?? new StdioServerTransport();
	const post = options.post ?? postMessage;
	const ensure =
		options.ensure ??
		async function found(daemon: DaemonOptions): Promise<Endpoint> {
			const { record } = await ensureDaemon(daemon, { log, ...options.ensureOptions });
			return endpointOf(daemon.home, record);
		};
	let endpoint: Promise<Endpoint> | null = null;
	let protocol: string | null = null;

	function connect(again: boolean): Promise<Endpoint> {
		if (!endpoint || again) {
			const next = ensure(options.daemon);
			endpoint = next;
			// A failed start is not kept: the next message tries again.
			next.catch(() => {
				if (endpoint === next) endpoint = null;
			});
		}
		return endpoint;
	}

	async function deliver(message: JSONRPCMessage): Promise<Array<JSONRPCMessage>> {
		let tried = false;
		for (;;) {
			const target = await connect(tried);
			try {
				const answer = await post(target, message, protocol);
				// The token changed under a restart, or another program took the port: find the daemon again, once.
				if (answer.status === 401 && !tried) {
					tried = true;
					continue;
				}
				return answer.messages;
			} catch (error) {
				// No answer at all: the daemon went away. Find or start the new one, and send once more.
				if (tried || error instanceof DaemonError) throw error;
				tried = true;
				log(`glasstab mcp: the daemon did not answer (${errorText(error)}); reconnecting`);
			}
		}
	}

	async function forward(message: JSONRPCMessage): Promise<void> {
		const id = idOf(message);
		try {
			const answers = await deliver(message);
			for (const answer of answers) {
				// An HTTP-level error from the daemon carries no id: it answers this request.
				const fixed =
					id !== null && "error" in answer && (answer as { id?: unknown }).id === null
						? ({ ...answer, id } as JSONRPCMessage)
						: answer;
				if (
					"result" in fixed &&
					typeof (fixed.result as { protocolVersion?: unknown }).protocolVersion === "string"
				)
					protocol = (fixed.result as { protocolVersion: string }).protocolVersion;
				await transport.send(fixed);
			}
		} catch (error) {
			log(`glasstab mcp: ${errorText(error)}`);
			if (id !== null)
				await transport.send({
					jsonrpc: "2.0",
					id,
					error: { code: -32603, message: `GlassTab: ${errorText(error)}` },
				});
		}
	}

	const closed = new Promise<void>(function waitClose(resolve) {
		transport.onclose = resolve;
		if (!options.transport) {
			process.stdin.once("end", function ended() {
				void transport.close();
			});
		}
	});
	transport.onerror = function failed(error) {
		log(`glasstab mcp: ${errorText(error)}`);
	};
	transport.onmessage = function received(message) {
		void forward(message);
	};
	// Started at once, so the daemon (and Chrome) is coming up while the agent initializes.
	void connect(false).catch(function failed(error: unknown) {
		log(`glasstab mcp: ${errorText(error)}`);
	});
	await transport.start();
	await closed;
}
