import assert from "node:assert/strict";
import { createServer } from "node:net";
import { describe, it } from "node:test";
import { Cdp, CdpError, type SocketLike } from "./cdp.js";

/** A socket that records what is sent and answers when told. */
class Socket implements SocketLike {
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	readonly sent: Array<Record<string, unknown>> = [];
	closed = false;
	throwOnSend = false;

	send(data: string): void {
		if (this.throwOnSend) throw new Error("socket is closing");
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}

	close(): void {
		this.closed = true;
	}

	deliver(message: object | string): void {
		this.onmessage?.({ data: typeof message === "string" ? message : JSON.stringify(message) });
	}
}

describe("Cdp", () => {
	it("correlates answers with requests by id", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		const first = cdp.send<{ value: number }>("Runtime.evaluate", { expression: "1" });
		const second = cdp.send<{ value: number }>("Runtime.evaluate", { expression: "2" }, "S1");
		assert.equal(socket.sent.length, 2);
		assert.equal(socket.sent[0]?.method, "Runtime.evaluate");
		assert.equal(socket.sent[0]?.sessionId, undefined);
		assert.equal(socket.sent[1]?.sessionId, "S1");
		assert.equal(cdp.inFlight, 2);
		// Answered out of order.
		socket.deliver({ id: socket.sent[1]?.id, result: { value: 2 } });
		socket.deliver({ id: socket.sent[0]?.id, result: { value: 1 } });
		assert.deepEqual(await first, { value: 1 });
		assert.deepEqual(await second, { value: 2 });
		assert.equal(cdp.inFlight, 0);
	});

	it("rejects a command the browser answers with an error", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		const call = cdp.send("Page.navigate", { url: "x" });
		socket.deliver({
			id: socket.sent[0]?.id,
			error: { message: "Cannot navigate to invalid URL" },
		});
		await assert.rejects(call, (error: unknown) => {
			assert.ok(error instanceof CdpError);
			assert.match(error.message, /Page\.navigate: Cannot navigate to invalid URL/);
			return true;
		});
	});

	it("times out a command that gets no answer", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		await assert.rejects(
			cdp.send("Runtime.evaluate", {}, undefined, 20),
			/did not answer in 20 ms/,
		);
		assert.equal(cdp.inFlight, 0);
	});

	it("rejects at once when the socket throws on send", async () => {
		const socket = new Socket();
		socket.throwOnSend = true;
		const cdp = new Cdp(socket, () => {});
		await assert.rejects(cdp.send("Browser.getVersion"), /socket is closing/);
		assert.equal(cdp.inFlight, 0);
	});

	it("tells listeners every event, with its session, and survives a listener that throws", async () => {
		const socket = new Socket();
		const logged: Array<string> = [];
		const cdp = new Cdp(socket, (line) => logged.push(line));
		const seen: Array<string> = [];
		cdp.on(() => {
			throw new Error("bad listener");
		});
		const stop = cdp.on((method, params, sessionId) =>
			seen.push(`${method}:${String(params.n)}:${sessionId ?? "-"}`),
		);
		socket.deliver({ method: "Page.loadEventFired", params: { n: 1 }, sessionId: "S1" });
		socket.deliver({ method: "Target.targetCreated", params: { n: 2 } });
		socket.deliver("not json");
		socket.deliver({ id: 999, result: {} });
		stop();
		socket.deliver({ method: "Page.loadEventFired", params: { n: 3 } });
		assert.deepEqual(seen, ["Page.loadEventFired:1:S1", "Target.targetCreated:2:-"]);
		// The throwing listener was never removed: it threw on all three events.
		assert.equal(logged.length, 3);
		assert.match(logged[0] ?? "", /bad listener/);
	});

	it("waits for one event, by session and match", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		const waited = cdp.waitFor("Page.frameStoppedLoading", {
			sessionId: "S2",
			match: (p) => p.frameId === "F2",
			timeoutMs: 1000,
		});
		socket.deliver({
			method: "Page.frameStoppedLoading",
			params: { frameId: "F2" },
			sessionId: "S1",
		});
		socket.deliver({
			method: "Page.frameStoppedLoading",
			params: { frameId: "F1" },
			sessionId: "S2",
		});
		socket.deliver({
			method: "Page.frameStoppedLoading",
			params: { frameId: "F2" },
			sessionId: "S2",
		});
		assert.deepEqual(await waited, { frameId: "F2" });
		await assert.rejects(cdp.waitFor("Never.happens", { timeoutMs: 10 }), /no event in 10 ms/);
	});

	it("sends and hears through a flat session", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		const session = cdp.session("S9");
		const heard: Array<string> = [];
		session.on((method) => heard.push(method));
		const call = session.send("Runtime.enable");
		assert.equal(socket.sent[0]?.sessionId, "S9");
		socket.deliver({ id: socket.sent[0]?.id, result: {} });
		await call;
		socket.deliver({ method: "Runtime.consoleAPICalled", params: {}, sessionId: "S9" });
		socket.deliver({ method: "Runtime.consoleAPICalled", params: {}, sessionId: "S8" });
		assert.deepEqual(heard, ["Runtime.consoleAPICalled"]);
		const detach = session.detach();
		assert.equal(socket.sent[1]?.method, "Target.detachFromTarget");
		assert.deepEqual(socket.sent[1]?.params, { sessionId: "S9" });
		socket.deliver({ id: socket.sent[1]?.id, result: {} });
		await detach;
	});

	it("fails every command in flight once when the socket closes, and tells closers", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		const reasons: Array<string> = [];
		cdp.onClose((reason) => reasons.push(reason));
		const pending = cdp.send("Runtime.evaluate");
		const waiting = cdp.waitFor("Page.loadEventFired", { timeoutMs: 5000 });
		socket.onclose?.({});
		socket.onclose?.({});
		await assert.rejects(pending, /the browser is gone/);
		await assert.rejects(waiting, /the browser is gone/);
		assert.deepEqual(reasons, ["the browser is gone"]);
		assert.equal(cdp.open, false);
		await assert.rejects(
			cdp.send("Browser.getVersion"),
			/Browser\.getVersion: the browser is gone/,
		);
		const late: Array<string> = [];
		cdp.onClose((reason) => late.push(reason));
		assert.deepEqual(late, ["the browser is gone"]);
	});

	it("closes its socket when let go of, and the browser keeps running", async () => {
		const socket = new Socket();
		const cdp = new Cdp(socket, () => {});
		const pending = cdp.send("Runtime.evaluate");
		cdp.close();
		cdp.close();
		assert.equal(socket.closed, true);
		await assert.rejects(pending, /closed here/);
	});

	it("cannot connect to a port where nothing speaks WebSocket", async () => {
		const server = createServer((socket) => socket.destroy());
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		try {
			await assert.rejects(
				Cdp.connect(`ws://127.0.0.1:${port}/devtools/browser/x`, 2000),
				(error: unknown) => error instanceof CdpError,
			);
		} finally {
			server.close();
		}
	});
});
