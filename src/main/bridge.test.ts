import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { type BridgeOptions, type Poster, runBridge } from "./bridge.js";
import type { Endpoint } from "./daemonClient.js";
import { until } from "./fakes.test.js";
import { parseDaemonOptions } from "./options.js";

type Transport = NonNullable<BridgeOptions["transport"]>;

/** An agent on the other end of stdio: sends messages in, collects what the bridge writes out. */
function agent(): {
	transport: Transport;
	sent: Array<JSONRPCMessage>;
	say(m: unknown): void;
	hangUp(): void;
} {
	const sent: Array<JSONRPCMessage> = [];
	const transport: Transport = {
		start: async () => {},
		send: async (message) => {
			sent.push(message);
		},
		close: async () => {
			transport.onclose?.();
		},
	};
	return {
		transport,
		sent,
		say(message) {
			transport.onmessage?.(message as JSONRPCMessage);
		},
		hangUp() {
			void transport.close();
		},
	};
}

function endpoints(): { ensure: (o: unknown) => Promise<Endpoint>; made: Array<Endpoint> } {
	const made: Array<Endpoint> = [];
	return {
		made,
		async ensure() {
			const n = made.length + 1;
			const e = { url: `http://127.0.0.1:${4000 + n}/mcp`, token: `k${n}`, port: 4000 + n, pid: n };
			made.push(e);
			return e;
		},
	};
}

const daemon = parseDaemonOptions([], { GLASSTAB_HOME: "/nowhere" });

function request(id: number, method: string, params: unknown = {}): unknown {
	return { jsonrpc: "2.0", id, method, params };
}

describe("runBridge", () => {
	it("starts the daemon at once, forwards each message, and ends when the agent hangs up", async () => {
		const a = agent();
		const e = endpoints();
		const posted: Array<{ port: number; message: JSONRPCMessage; protocol: string | null }> = [];
		const post: Poster = async (endpoint, message, protocol) => {
			posted.push({ port: endpoint.port, message, protocol });
			const id = (message as { id?: number }).id;
			if (id === undefined) return { status: 202, messages: [] };
			if ((message as { method: string }).method === "initialize")
				return {
					status: 200,
					messages: [
						{ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } } as JSONRPCMessage,
					],
				};
			return {
				status: 200,
				messages: [{ jsonrpc: "2.0", id, result: { tools: [] } } as JSONRPCMessage],
			};
		};
		const done = runBridge({
			daemon,
			transport: a.transport,
			ensure: e.ensure,
			post,
			log: () => {},
		});
		await until(() => e.made.length === 1);
		a.say(request(1, "initialize"));
		await until(() => a.sent.length === 1);
		a.say({ jsonrpc: "2.0", method: "notifications/initialized" });
		a.say(request(2, "tools/list"));
		await until(() => a.sent.length === 2);
		a.hangUp();
		await done;
		assert.equal(e.made.length, 1);
		assert.deepEqual(
			posted.map((p) => [p.port, (p.message as { method: string }).method, p.protocol]),
			[
				[4001, "initialize", null],
				[4001, "notifications/initialized", "2025-06-18"],
				[4001, "tools/list", "2025-06-18"],
			],
		);
		assert.deepEqual(
			a.sent.map((m) => (m as { id: number }).id),
			[1, 2],
		);
	});

	it("finds the daemon again and resends once when it went away", async () => {
		const a = agent();
		const e = endpoints();
		const lines: Array<string> = [];
		const post: Poster = async (endpoint, message) => {
			if (endpoint.port === 4001) throw new TypeError("fetch failed");
			const id = (message as { id: number }).id;
			return { status: 200, messages: [{ jsonrpc: "2.0", id, result: {} } as JSONRPCMessage] };
		};
		const done = runBridge({
			daemon,
			transport: a.transport,
			ensure: e.ensure,
			post,
			log: (l) => lines.push(l),
		});
		a.say(request(7, "tools/list"));
		await until(() => a.sent.length === 1);
		a.hangUp();
		await done;
		assert.equal(e.made.length, 2);
		assert.deepEqual(a.sent[0], { jsonrpc: "2.0", id: 7, result: {} });
		assert.ok(lines.some((l) => /reconnecting/.test(l)));
	});

	it("finds the daemon again on a 401 (a restart changed the token)", async () => {
		const a = agent();
		const e = endpoints();
		const post: Poster = async (endpoint, message) => {
			const id = (message as { id: number }).id;
			if (endpoint.token === "k1")
				return {
					status: 401,
					messages: [
						{
							jsonrpc: "2.0",
							id: null,
							error: { code: -32000, message: "unauthorized" },
						} as unknown as JSONRPCMessage,
					],
				};
			return {
				status: 200,
				messages: [{ jsonrpc: "2.0", id, result: { ok: true } } as JSONRPCMessage],
			};
		};
		const done = runBridge({
			daemon,
			transport: a.transport,
			ensure: e.ensure,
			post,
			log: () => {},
		});
		a.say(request(3, "tools/list"));
		await until(() => a.sent.length === 1);
		a.hangUp();
		await done;
		assert.deepEqual(a.sent[0], { jsonrpc: "2.0", id: 3, result: { ok: true } });
	});

	it("answers an error with no id as the request's, and a dead daemon as -32603", async () => {
		const a = agent();
		const e = endpoints();
		let fail = false;
		const post: Poster = async () => {
			if (fail) throw new TypeError("fetch failed");
			return {
				status: 413,
				messages: [
					{
						jsonrpc: "2.0",
						id: null,
						error: { code: -32000, message: "too large" },
					} as unknown as JSONRPCMessage,
				],
			};
		};
		const done = runBridge({
			daemon,
			transport: a.transport,
			ensure: e.ensure,
			post,
			log: () => {},
		});
		a.say(request(4, "tools/call"));
		await until(() => a.sent.length === 1);
		assert.deepEqual(a.sent[0], {
			jsonrpc: "2.0",
			id: 4,
			error: { code: -32000, message: "too large" },
		});
		fail = true;
		a.say(request(5, "tools/call"));
		await until(() => a.sent.length === 2);
		const second = a.sent[1] as { id: number; error: { code: number; message: string } };
		assert.equal(second.id, 5);
		assert.equal(second.error.code, -32603);
		assert.match(second.error.message, /^GlassTab: fetch failed/);
		a.hangUp();
		await done;
	});

	it("tries to start the daemon again after a failed start", async () => {
		const a = agent();
		let tries = 0;
		const ensure = async (): Promise<Endpoint> => {
			tries++;
			if (tries === 1) throw new Error("no Chrome");
			return { url: "http://127.0.0.1:4100/mcp", token: String(tries), port: 4100, pid: 1 };
		};
		const post: Poster = async (_e, message) => ({
			status: 200,
			messages: [
				{ jsonrpc: "2.0", id: (message as { id: number }).id, result: {} } as JSONRPCMessage,
			],
		});
		const done = runBridge({ daemon, transport: a.transport, ensure, post, log: () => {} });
		await until(() => tries === 1);
		a.say(request(6, "ping"));
		await until(() => a.sent.length === 1);
		assert.equal(tries, 2);
		assert.deepEqual(a.sent[0], { jsonrpc: "2.0", id: 6, result: {} });
		a.hangUp();
		await done;
	});
});
