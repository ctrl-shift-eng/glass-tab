// The daemon's HTTP server: Streamable HTTP MCP at /mcp, on 127.0.0.1 only, behind one bearer token. Node's own
// http server.
//
// Every request is checked before anything else:
//
// - `Host` must be `127.0.0.1:<port>` or `localhost:<port>`: a page on another name that resolves to this machine
//   (DNS rebinding) is refused with 403.
// - `Origin`, when a browser sends one, must be `http://127.0.0.1:<port>` or `http://localhost:<port>`: a page on
//   any other site cannot drive the daemon from a person's browser (403).
// - `/mcp`, the API and `/stop` need `Authorization: Bearer <token>` (the 0600 `<home>/token`), compared in
//   constant time; without it they answer 401 with the `glasstab` realm.
//
// `/health` answers without the token: name, version, the daemon's id, pid and port, never the token. Other routes
// (the stop command, the API, the status page) are the caller's, offered each request in turn.
//
// Stateless MCP: each POST gets a server and a transport of its own, with every tool registered, and no session is
// kept. A client never holds a session id the daemon forgot when it restarted; tabs and runs live in the daemon.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { register, type Tool } from "./mcpTools.js";
import { bearerOf, REALM, tokenMatches } from "./serverFile.js";

/** The daemon's default port on 127.0.0.1. `--port` or GLASSTAB_PORT sets another; 0 takes any free one. */
export const DEFAULT_PORT = 4317;
/** The only address the daemon listens on. */
export const LOOPBACK = "127.0.0.1";
/** A request's body, at most: an upload's pieces fit. */
const BODY_BYTES = 32 * 1024 * 1024;

/** What a route is told of the request it is offered. */
export interface RouteContext {
	url: URL;
	/** The request carries the bearer token. */
	authorized: boolean;
	port: number;
}

/** A route: answers the request and says true, or says false to let the next one try. */
export type Route = (
	request: IncomingMessage,
	response: ServerResponse,
	context: RouteContext,
) => boolean | Promise<boolean>;

export interface McpServerOptions {
	token: string;
	/** 0: any free port. */
	port: number;
	tools: () => ReadonlyArray<Tool>;
	version: string;
	/** The daemon's lasting id (serverId.ts), answered by /health. */
	serverId: string;
	routes?: ReadonlyArray<Route>;
	log?: (line: string) => void;
	/** A request's body, at most (bytes). Default 32 MiB. */
	bodyBytes?: number;
}

export interface RunningMcp {
	port: number;
	url: string;
	close(): Promise<void>;
}

/** The Host values a request to this daemon may carry. Pure. */
export function allowedHosts(port: number): Array<string> {
	return [`127.0.0.1:${port}`, `localhost:${port}`];
}

/** The Origin values a browser page on this daemon sends. Pure. */
export function allowedOrigins(port: number): Array<string> {
	return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

/** Why a request's Host and Origin headers are refused, or null when they are this daemon's. Pure. */
export function originProblem(
	headers: { host?: string | undefined; origin?: string | undefined },
	port: number,
): string | null {
	const host = (headers.host ?? "").trim().toLowerCase();
	if (!allowedHosts(port).includes(host))
		return `the Host header must be 127.0.0.1:${port} or localhost:${port}`;
	const origin = headers.origin;
	if (origin !== undefined && !allowedOrigins(port).includes(origin.trim().toLowerCase()))
		return "requests from another origin are refused";
	return null;
}

/** Answers JSON. */
export function sendJson(
	response: ServerResponse,
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): void {
	response.writeHead(status, {
		"content-type": "application/json",
		"cache-control": "no-store",
		...headers,
	});
	response.end(`${JSON.stringify(body)}\n`);
}

/** A JSON-RPC error as the MCP endpoint answers one. */
function rpcError(
	response: ServerResponse,
	status: number,
	message: string,
	headers: Record<string, string> = {},
): void {
	sendJson(
		response,
		status,
		{ jsonrpc: "2.0", error: { code: -32000, message }, id: null },
		headers,
	);
}

/** Answers 401 with the daemon's realm, which `answersAsServer` (serverFile.ts) recognizes. */
export function unauthorized(response: ServerResponse): void {
	rpcError(response, 401, "unauthorized: send Authorization: Bearer <token>", {
		"www-authenticate": `Bearer realm="${REALM}"`,
	});
}

async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
	if (Number(request.headers["content-length"] ?? 0) > limit) throw new Error("too large");
	const chunks: Array<Buffer> = [];
	let size = 0;
	for await (const chunk of request) {
		const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		size += piece.length;
		if (size > limit) throw new Error("too large");
		chunks.push(piece);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Starts listening on 127.0.0.1. */
export async function startMcpServer(options: McpServerOptions): Promise<RunningMcp> {
	const log = options.log ?? console.error;
	let port = options.port;

	async function mcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method !== "POST")
			return rpcError(response, 405, "method not allowed: this server is stateless, POST only", {
				allow: "POST",
			});
		let body: unknown;
		try {
			body = await readBody(request, options.bodyBytes ?? BODY_BYTES);
		} catch (error) {
			if (error instanceof Error && error.message === "too large")
				// The rest of the body is not read, so the connection cannot carry another request.
				return rpcError(response, 413, "the request is too large", { connection: "close" });
			return rpcError(response, 400, "not JSON");
		}
		const server = new McpServer(
			{ name: "glasstab", version: options.version },
			{ capabilities: { tools: {} } },
		);
		register(server, options.tools());
		// No session id generator: stateless, a server and a transport for this request only.
		const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
		response.on("close", function closed() {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(request, response, body);
	}

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const problem = originProblem(
			{ host: request.headers.host, origin: request.headers.origin },
			port,
		);
		if (problem) return sendJson(response, 403, { error: `forbidden: ${problem}` });
		const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
		if (url.pathname === "/health") {
			if (request.method !== "GET" && request.method !== "HEAD")
				return sendJson(response, 405, { error: "GET only" }, { allow: "GET" });
			return sendJson(response, 200, {
				ok: true,
				name: "glasstab",
				version: options.version,
				serverId: options.serverId,
				pid: process.pid,
				port,
			});
		}
		const authorized = tokenMatches(options.token, bearerOf(request.headers.authorization));
		if (url.pathname === "/mcp") {
			if (!authorized) return unauthorized(response);
			return mcp(request, response);
		}
		for (const route of options.routes ?? [])
			if (await route(request, response, { url, authorized, port })) return;
		sendJson(response, 404, { error: "not found: the MCP endpoint is /mcp" });
	}

	const server: Server = createServer(function listener(request, response) {
		void handle(request, response).catch(function failed(error: unknown) {
			log(`mcp: ${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) rpcError(response, 500, "internal error");
			else response.end();
		});
	});
	server.on("upgrade", function refuse(_request, socket) {
		socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
		socket.destroy();
	});
	await new Promise<void>(function listening(resolve, reject) {
		server.once("error", reject);
		server.listen(options.port, LOOPBACK, function ready() {
			server.off("error", reject);
			resolve();
		});
	});
	port = (server.address() as AddressInfo).port;
	const url = `http://${LOOPBACK}:${port}/mcp`;
	log(`glasstab: MCP at ${url}`);
	return {
		port,
		url,
		close() {
			return new Promise<void>(function closing(resolve) {
				server.closeAllConnections();
				server.close(function closed() {
					resolve();
				});
			});
		},
	};
}
