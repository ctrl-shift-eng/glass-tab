import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { after, before, describe, it } from "node:test";
import { z } from "zod";
import {
	allowedHosts,
	allowedOrigins,
	originProblem,
	type RunningMcp,
	sendJson,
	startMcpServer,
} from "./mcpServer.js";
import { tool } from "./mcpTools.js";

interface Answer {
	status: number;
	headers: Record<string, string | Array<string> | undefined>;
	body: string;
}

/** A raw request, so a test can set Host and Origin as it likes. */
function send(
	port: number,
	options: { method?: string; path?: string; headers?: Record<string, string>; body?: unknown },
): Promise<Answer> {
	const body = options.body === undefined ? undefined : JSON.stringify(options.body);
	return new Promise(function sent(resolve, reject) {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method: options.method ?? "GET",
				path: options.path ?? "/",
				headers: {
					host: `127.0.0.1:${port}`,
					...(body !== undefined
						? {
								"content-type": "application/json",
								accept: "application/json, text/event-stream",
							}
						: {}),
					...options.headers,
				},
			},
			function answered(res) {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					text += chunk;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

const secret = randomBytes(16).toString("hex");
const routed: Array<{ path: string; authorized: boolean }> = [];
let mcp: RunningMcp;

function bearer(value: string = secret): Record<string, string> {
	return { authorization: `Bearer ${value}` };
}

function rpc(method: string, params: unknown, id = 1): unknown {
	return { jsonrpc: "2.0", id, method, params };
}

before(async () => {
	mcp = await startMcpServer({
		token: secret,
		port: 0,
		version: "9.9.9",
		serverId: "srv-test",
		log: () => {},
		tools: () => [
			tool("echo", "Says it back.", { text: z.string().max(10) }, async (a) => ({ said: a.text })),
			tool(
				"fail",
				"Always fails.",
				{},
				async () => {
					throw new Error("tab-not-found: no tab zz");
				},
				"write",
			),
		],
		routes: [
			(req, res, context) => {
				if (context.url.pathname !== "/probe") return false;
				routed.push({ path: context.url.pathname, authorized: context.authorized });
				sendJson(res, 200, { method: req.method });
				return true;
			},
		],
	});
});

after(async () => {
	await mcp.close();
});

describe("originProblem", () => {
	it("allows this daemon's Host and Origin", () => {
		assert.deepEqual(allowedHosts(4317), ["127.0.0.1:4317", "localhost:4317"]);
		assert.deepEqual(allowedOrigins(4317), ["http://127.0.0.1:4317", "http://localhost:4317"]);
		assert.equal(originProblem({ host: "127.0.0.1:4317" }, 4317), null);
		assert.equal(
			originProblem({ host: "LOCALHOST:4317", origin: "http://localhost:4317" }, 4317),
			null,
		);
	});

	it("refuses another Host, a missing one, another port and another Origin", () => {
		assert.match(String(originProblem({ host: "evil.example:4317" }, 4317)), /Host header/);
		assert.match(String(originProblem({}, 4317)), /Host header/);
		assert.match(String(originProblem({ host: "127.0.0.1:4318" }, 4317)), /Host header/);
		assert.match(
			String(originProblem({ host: "127.0.0.1:4317", origin: "https://evil.example" }, 4317)),
			/another origin/,
		);
		assert.match(
			String(originProblem({ host: "127.0.0.1:4317", origin: "null" }, 4317)),
			/another origin/,
		);
	});
});

describe("startMcpServer", () => {
	it("listens on 127.0.0.1 on a free port", () => {
		assert.ok(mcp.port > 0);
		assert.equal(mcp.url, `http://127.0.0.1:${mcp.port}/mcp`);
	});

	it("answers /health without the token, and never says the token", async () => {
		const answer = await send(mcp.port, { path: "/health" });
		assert.equal(answer.status, 200);
		const health = JSON.parse(answer.body) as Record<string, unknown>;
		assert.deepEqual(health, {
			ok: true,
			name: "glasstab",
			version: "9.9.9",
			serverId: "srv-test",
			pid: process.pid,
			port: mcp.port,
		});
		assert.ok(!answer.body.includes(secret));
	});

	it("refuses /mcp without the token, or with another, with 401 and the realm", async () => {
		for (const headers of [{}, bearer("wrong"), { authorization: secret }]) {
			const answer = await send(mcp.port, {
				method: "POST",
				path: "/mcp",
				headers,
				body: rpc("tools/list", {}),
			});
			assert.equal(answer.status, 401);
			assert.equal(answer.headers["www-authenticate"], 'Bearer realm="glasstab"');
			assert.match(answer.body, /unauthorized/);
		}
	});

	it("refuses a request on another Host with 403, token or not", async () => {
		for (const path of ["/health", "/mcp"]) {
			const answer = await send(mcp.port, {
				method: "POST",
				path,
				headers: { ...bearer(), host: `rebind.example:${mcp.port}` },
				body: rpc("tools/list", {}),
			});
			assert.equal(answer.status, 403);
			assert.match(answer.body, /forbidden/);
		}
	});

	it("refuses a request from another Origin with 403", async () => {
		const answer = await send(mcp.port, {
			method: "POST",
			path: "/mcp",
			headers: { ...bearer(), origin: "https://evil.example" },
			body: rpc("tools/list", {}),
		});
		assert.equal(answer.status, 403);
		const ok = await send(mcp.port, {
			path: "/health",
			headers: { origin: `http://localhost:${mcp.port}`, host: `localhost:${mcp.port}` },
		});
		assert.equal(ok.status, 200);
	});

	it("lists and calls tools with the token, statelessly", async () => {
		const listed = await send(mcp.port, {
			method: "POST",
			path: "/mcp",
			headers: bearer(),
			body: rpc("tools/list", {}),
		});
		assert.equal(listed.status, 200);
		const tools = (JSON.parse(listed.body) as { result: { tools: Array<Record<string, unknown>> } })
			.result.tools;
		assert.deepEqual(
			tools.map((t) => t.name),
			["echo", "fail"],
		);
		const fail = tools.find((t) => t.name === "fail") as { annotations: Record<string, unknown> };
		assert.equal(fail.annotations.destructiveHint, true);

		const called = await send(mcp.port, {
			method: "POST",
			path: "/mcp",
			headers: bearer(),
			body: rpc("tools/call", { name: "echo", arguments: { text: "hi" } }, 2),
		});
		const result = (
			JSON.parse(called.body) as { result: { content: Array<{ text: string }>; isError?: boolean } }
		).result;
		assert.equal(result.isError, undefined);
		assert.deepEqual(JSON.parse(result.content[0]?.text ?? ""), { said: "hi" });
	});

	it("answers a tool's error and bad arguments as isError text", async () => {
		const failed = await send(mcp.port, {
			method: "POST",
			path: "/mcp",
			headers: bearer(),
			body: rpc("tools/call", { name: "fail", arguments: {} }, 3),
		});
		const result = (
			JSON.parse(failed.body) as { result: { content: Array<{ text: string }>; isError?: boolean } }
		).result;
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, "tab-not-found: no tab zz");

		const bad = await send(mcp.port, {
			method: "POST",
			path: "/mcp",
			headers: bearer(),
			body: rpc("tools/call", { name: "echo", arguments: { text: "far too long" } }, 4),
		});
		assert.match(bad.body, /"isError":\s*true|too_big|Too big|invalid/i);
	});

	it("answers GET /mcp with 405, and a body that is not JSON with 400", async () => {
		const get = await send(mcp.port, { path: "/mcp", headers: bearer() });
		assert.equal(get.status, 405);
		const notJson = await new Promise<number>((resolve, reject) => {
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port: mcp.port,
					method: "POST",
					path: "/mcp",
					headers: { ...bearer(), "content-type": "application/json" },
				},
				(res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				},
			);
			req.on("error", reject);
			req.end("{nope");
		});
		assert.equal(notJson, 400);
	});

	it("offers other paths to the routes, saying whether the token came, else 404", async () => {
		routed.length = 0;
		assert.equal((await send(mcp.port, { path: "/probe" })).status, 200);
		assert.equal((await send(mcp.port, { path: "/probe", headers: bearer() })).status, 200);
		assert.deepEqual(routed, [
			{ path: "/probe", authorized: false },
			{ path: "/probe", authorized: true },
		]);
		assert.equal((await send(mcp.port, { path: "/elsewhere", headers: bearer() })).status, 404);
	});
});
